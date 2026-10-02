import { randomBytes } from 'node:crypto'

import { Prisma } from '../generated/prisma/client'

type Tx = Prisma.TransactionClient

/** webhooks-spec §3. `charge.completed` and `charge.blocked` only after AML (§1). */
export type WebhookType =
  | 'mandate.activated'
  | 'mandate.cancelled'
  | 'mandate.exhausted'
  | 'mandate.expiring'
  | 'charge.completed'
  | 'charge.failed'
  | 'charge.blocked'
  | 'charge.overdue'
  | 'payout.completed'
  | 'payout.failed'

/** Time-ordered and unique: 12 hex of milliseconds, 20 hex random. */
export function newEventId(now = Date.now()) {
  return `evt_${now.toString(16).padStart(12, '0')}${randomBytes(10).toString('hex')}`
}

/**
 * Records a webhook event inside the caller's transaction. `dedupKey` names the fact (one event
 * per fact): recording it again changes nothing, so a retried job never sends a second
 * `charge.completed`. The body is fixed here; delivery only signs and sends these bytes.
 */
export async function recordEvent(tx: Tx, e: { merchantId: string; type: WebhookType; dedupKey: string; data: Record<string, unknown> }) {
  const now = new Date()
  const id = newEventId(now.getTime())
  const body = JSON.stringify({ event: e.type, event_id: id, created_at: now.toISOString(), data: e.data })
  const { count } = await tx.webhookEvent.createMany({
    data: [{ id, merchantId: e.merchantId, type: e.type, dedupKey: e.dedupKey, body, createdAt: now }],
    skipDuplicates: true,
  })
  if (count !== 1) return null
  await tx.webhookDelivery.create({ data: { eventId: id, merchantId: e.merchantId, status: 'pending', nextAttemptAt: now } })
  return id
}

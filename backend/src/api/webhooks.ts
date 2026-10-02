import { Hono } from 'hono'
import { z } from 'zod'

import type { DbClient } from '../db'
import { checkWebhookUrl, webhookSecretOf } from '../merchants/merchants'
import { createWebhookDispatcher, sendSigned } from '../webhooks/delivery'
import { newEventId } from '../webhooks/outbox'
import { badRequest, notFound } from './errors'
import { parseBody } from './plans'
import type { ApiEnv } from './routes'
import type { Secrets } from './secrets'

/** webhooks-spec §5-6: test sends, delivery history, manual retry. */

const eventTypes = [
  'mandate.activated',
  'mandate.cancelled',
  'mandate.exhausted',
  'mandate.expiring',
  'charge.completed',
  'charge.failed',
  'charge.blocked',
  'charge.overdue',
  'payout.completed',
  'payout.failed',
] as const

const testSchema = z.object({ event: z.enum(eventTypes), webhook_url: z.string().max(2000).optional() }).strict()

/** Obviously fake data with the real shape (webhooks-spec §2). */
function sample(event: string) {
  const charge = {
    charge_id: 'ch_test',
    mandate_id: 'md_test',
    plan_id: 'pl_test',
    customer_ref: 'tg_123456789',
    status: event === 'charge.failed' ? 'failed' : event === 'charge.blocked' ? 'blocked' : event === 'charge.overdue' ? 'overdue' : 'completed',
    amount_charged: '4.12',
    merchant_amount: '4.00',
    commission: '0.02',
    transaction_fee: '0.10',
    network: 'bsc',
    token: 'USDT',
    tx_hash: `0x${'0'.repeat(64)}`,
    payer_address: `0x${'0'.repeat(40)}`,
    charges_done: 3,
    max_charges: 12,
    metadata: { test: true },
  }
  if (event.startsWith('charge.')) return charge
  if (event.startsWith('payout.')) return { payout_id: 'po_test', status: event === 'payout.failed' ? 'failed' : 'completed', network: 'bsc', token: 'USDT', amount: '1000.00', address: `0x${'0'.repeat(40)}`, tx_hash: null }
  return { mandate_id: 'md_test', plan_id: 'pl_test', customer_ref: 'tg_123456789', status: event.split('.')[1], network: 'bsc', token: 'USDT', metadata: { test: true } }
}

export function createWebhookRoutes(opts: { prisma: DbClient; secrets: Secrets; testnet: boolean }) {
  const { prisma } = opts
  const routes = new Hono<ApiEnv>()
  const dispatcher = createWebhookDispatcher({ prisma, secrets: opts.secrets, allowPrivate: opts.testnet, log: () => {} })

  // Synchronous, nothing stored: the merchant sees at once what their endpoint answered (§6).
  routes.post('/test', async (c) => {
    const body = parseBody(testSchema, c.get('rawBody'))
    const merchant = await prisma.merchant.findUniqueOrThrow({ where: { id: c.get('merchantId') } })
    const raw = body.webhook_url ?? merchant.webhookUrl
    if (!raw) throw badRequest('No webhook_url given and none configured')
    let url: string
    try {
      url = checkWebhookUrl(raw, opts.testnet)
    } catch (e) {
      throw badRequest((e as Error).message)
    }
    const secret = await webhookSecretOf(prisma, opts.secrets, merchant.id)
    if (!secret) throw badRequest('No webhook secret: ask us to issue one')
    const id = newEventId()
    const payload = JSON.stringify({ event: body.event, event_id: id, created_at: new Date().toISOString(), test: true, data: sample(body.event) })
    const r = await sendSigned(url, secret, id, payload, { allowPrivate: opts.testnet, keepResponse: true })
    return c.json({ event_id: id, delivered: r.ok, status_code: r.statusCode, error: r.error, duration_ms: r.durationMs, response_body: r.responseBody ?? null })
  })

  routes.get('/deliveries', async (c) => {
    const merchantId = c.get('merchantId')
    const eventId = c.req.query('event_id')
    const rows = await prisma.webhookDelivery.findMany({
      where: { merchantId, ...(eventId ? { eventId } : {}) },
      orderBy: { updatedAt: 'desc' },
      take: Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 100),
    })
    const events = await prisma.webhookEvent.findMany({ where: { id: { in: rows.map((r) => r.eventId) } } })
    const attempts = await prisma.webhookAttempt.findMany({ where: { eventId: { in: rows.map((r) => r.eventId) } }, orderBy: { attempt: 'asc' } })
    return c.json({
      data: rows.map((r) => ({
        delivery_id: r.eventId,
        event_id: r.eventId,
        event: events.find((e) => e.id === r.eventId)?.type,
        status: r.status,
        attempts: attempts
          .filter((a) => a.eventId === r.eventId)
          .map((a) => ({ attempt: a.attempt, at: a.startedAt.toISOString(), status_code: a.statusCode, error: a.error, duration_ms: a.durationMs })),
        next_attempt_at: r.status === 'pending' ? r.nextAttemptAt.toISOString() : null,
        delivered_at: r.deliveredAt?.toISOString() ?? null,
      })),
    })
  })

  routes.post('/deliveries/:id/retry', async (c) => {
    if (!(await dispatcher.retryNow(c.get('merchantId'), c.req.param('id')))) throw notFound('Delivery')
    return c.json({ delivery_id: c.req.param('id'), status: 'pending' }, 202)
  })

  return routes
}

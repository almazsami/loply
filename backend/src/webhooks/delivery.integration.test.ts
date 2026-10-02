import { afterAll, describe, expect, test } from 'bun:test'
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

import { createApp } from '../app'
import { createSecrets } from '../api/secrets'
import { signedRequest } from '../api/test-client'
import { createPrisma } from '../db'
import { createMerchant } from '../merchants/merchants'
import { createWebhookDispatcher, retrySchedule } from './delivery'
import { recordEvent } from './outbox'

// Webhook delivery, webhooks-spec §2, §4, §5.
const prisma = createPrisma(Bun.env.DATABASE_URL!)
const secrets = createSecrets(randomBytes(32).toString('base64'))

type Received = { body: string; signature: string; eventId: string }

/** A merchant's endpoint on this machine. `answer` decides the status of each call. */
function receiver(answer: (n: number) => number | 'redirect') {
  const received: Received[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      received.push({ body: await req.text(), signature: req.headers.get('x-loply-signature') ?? '', eventId: req.headers.get('x-loply-event-id') ?? '' })
      const a = answer(received.length)
      if (a === 'redirect') return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:1/elsewhere' } })
      return new Response('ok', { status: a })
    },
  })
  return { url: `http://127.0.0.1:${server.port}/hook`, received, stop: () => server.stop(true) }
}
const servers: { stop: () => void }[] = []
afterAll(async () => {
  for (const s of servers) s.stop()
  await prisma.$disconnect()
})

async function setup(answer: (n: number) => number | 'redirect' = () => 200) {
  const r = receiver(answer)
  servers.push(r)
  const m = await createMerchant(prisma, secrets, { name: 'webhook test vpn', webhookUrl: r.url })
  const dispatcher = createWebhookDispatcher({ prisma, secrets, allowPrivate: true, log: () => {} })
  const emit = (type: 'charge.completed' | 'mandate.activated' = 'charge.completed', key: string = randomUUID()) =>
    prisma.$transaction((tx) => recordEvent(tx, { merchantId: m.merchantId, type, dedupKey: `${type}:${key}`, data: { charge_id: 'ch_1', amount_charged: '4.12' } }))
  const delivery = (eventId: string) => prisma.webhookDelivery.findUniqueOrThrow({ where: { eventId } })
  return { ...r, m, dispatcher, emit, delivery }
}

/** What the merchant does (webhooks-spec §4): raw body, HMAC, constant-time compare, 5 minutes. */
function merchantVerifies(secret: string, h: Received) {
  const [t, v1] = h.signature.split(',').map((p) => p.split('=')[1]!)
  const expected = createHmac('sha256', secret).update(`${t}.${h.body}`).digest()
  const fresh = Math.abs(Date.now() / 1000 - Number(t)) < 300
  return fresh && timingSafeEqual(expected, Buffer.from(v1!, 'hex'))
}

describe('delivery', () => {
  test('signed as the spec says; the merchant can verify it; event id in header and body', async () => {
    const s = await setup()
    const id = (await s.emit())!
    await s.dispatcher.deliverOne(id)
    expect(s.received).toHaveLength(1)
    const got = s.received[0]!
    expect(merchantVerifies(s.m.webhookSecret, got)).toBe(true)
    expect(merchantVerifies(s.m.apiSecret, got)).toBe(false)
    expect(got.eventId).toBe(id)
    expect(JSON.parse(got.body)).toMatchObject({ event: 'charge.completed', event_id: id, data: { charge_id: 'ch_1', amount_charged: '4.12' } })
    expect(await s.delivery(id)).toMatchObject({ status: 'delivered', attempts: 1, lastStatusCode: 200 })
  })

  test('one fact, one event: recording it again sends nothing new', async () => {
    const s = await setup()
    const first = await s.emit('charge.completed', 'same')
    const again = await s.emit('charge.completed', 'same')
    expect(first).not.toBeNull()
    expect(again).toBeNull()
    expect(await prisma.webhookEvent.count({ where: { merchantId: s.m.merchantId } })).toBe(1)
  })

  test('retries on the schedule with the same bytes and event id; 2xx ends it', async () => {
    const s = await setup((n) => (n <= 2 ? 500 : 204))
    const id = (await s.emit())!
    let now = new Date()
    for (let i = 0; i < 3; i++) {
      await s.dispatcher.deliverDue(50, now)
      const d = await s.delivery(id)
      if (d.status === 'delivered') break
      expect(d.status).toBe('pending')
      // Next attempt exactly per webhooks-spec §5: +1 min after the first failure, +5 min after the second.
      expect(Math.round((d.nextAttemptAt.getTime() - now.getTime()) / 1000)).toBeGreaterThanOrEqual(retrySchedule[d.attempts]! - 2)
      // Not earlier.
      await s.dispatcher.deliverDue(50, new Date(d.nextAttemptAt.getTime() - 1000))
      expect((await s.delivery(id)).attempts).toBe(d.attempts)
      now = new Date(d.nextAttemptAt.getTime() + 1)
    }
    expect(s.received).toHaveLength(3)
    expect(new Set(s.received.map((r) => r.body)).size).toBe(1)
    expect(new Set(s.received.map((r) => r.eventId))).toEqual(new Set([id]))
    expect(await s.delivery(id)).toMatchObject({ status: 'delivered', attempts: 3, lastStatusCode: 204 })
    expect(await prisma.webhookAttempt.count({ where: { eventId: id } })).toBe(3)
  })

  test('seven failures, then failed; a manual retry sends once more', async () => {
    const s = await setup(() => 503)
    const id = (await s.emit())!
    for (let i = 0; i < 7; i++) await s.dispatcher.deliverOne(id)
    expect(await s.delivery(id)).toMatchObject({ status: 'failed', attempts: 7 })
    await s.dispatcher.deliverDue(50, new Date(Date.now() + 10 * 86_400_000))
    expect(s.received).toHaveLength(7)
    expect(await s.dispatcher.retryNow(s.m.merchantId, id)).toBe(true)
    expect(await s.dispatcher.retryNow('00000000-0000-4000-8000-000000000000', id)).toBe(false)
    await s.dispatcher.deliverDue(50)
    expect(s.received).toHaveLength(8)
  })

  test('a redirect is a failure and is not followed', async () => {
    const s = await setup(() => 'redirect')
    const id = (await s.emit())!
    expect(await s.dispatcher.deliverOne(id)).toBe('retry')
    expect((await s.delivery(id)).lastStatusCode).toBe(302)
  })

  test('two dispatchers at once deliver every event exactly once', async () => {
    const s = await setup()
    const ids = await Promise.all(Array.from({ length: 12 }, () => s.emit()))
    const other = createWebhookDispatcher({ prisma, secrets, allowPrivate: true, log: () => {} })
    await Promise.all([s.dispatcher.deliverDue(50), other.deliverDue(50), s.dispatcher.deliverDue(50)])
    expect(s.received).toHaveLength(12)
    expect(new Set(s.received.map((r) => r.eventId))).toEqual(new Set(ids as string[]))
  })

  test('a delivery that throws does not hold up the others', async () => {
    const s = await setup()
    const broken = await createMerchant(prisma, createSecrets(randomBytes(32).toString('base64')), { name: 'other master key', webhookUrl: s.url })
    const bad = (await prisma.$transaction((tx) => recordEvent(tx, { merchantId: broken.merchantId, type: 'mandate.activated', dedupKey: `x:${randomUUID()}`, data: {} })))!
    const good = (await s.emit())!
    const now = new Date(Date.now() + 1000)
    const result = await s.dispatcher.deliverDue(500, now)
    expect(result.error).toBeGreaterThanOrEqual(1)
    expect(s.received.map((r) => r.eventId)).toContain(good)
    expect(s.received.map((r) => r.eventId)).not.toContain(bad)
    const d = await s.delivery(bad)
    expect(d).toMatchObject({ status: 'pending', attempts: 0 })
    expect(d.nextAttemptAt.getTime() - now.getTime()).toBe(300_000)
  })

  test('no URL: no_endpoint, nothing sent', async () => {
    const m = await createMerchant(prisma, secrets, { name: 'no hook' })
    const id = (await prisma.$transaction((tx) => recordEvent(tx, { merchantId: m.merchantId, type: 'mandate.activated', dedupKey: `x:${randomUUID()}`, data: {} })))!
    const d = createWebhookDispatcher({ prisma, secrets, allowPrivate: true, log: () => {} })
    expect(await d.deliverOne(id)).toBe('no_endpoint')
  })

  test('outside testnet, an endpoint that resolves to a private address is never called', async () => {
    const s = await setup()
    const strict = createWebhookDispatcher({ prisma, secrets, allowPrivate: false, resolve: async () => ['10.0.0.5'], log: () => {} })
    const id = (await s.emit())!
    expect(await strict.deliverOne(id)).toBe('retry')
    expect(s.received).toHaveLength(0)
    expect((await s.delivery(id)).lastError).toBe('endpoint resolves to a private address')
  })
})

describe('API', () => {
  test('POST /webhooks/test sends a signed sample and shows what the endpoint answered', async () => {
    const s = await setup(() => 418)
    const app = createApp({ prisma, merchantApi: { prisma, secrets, networks: [], testnet: true } })
    const res = await signedRequest(app, { merchantId: s.m.merchantId, secret: s.m.apiSecret, method: 'POST', path: '/v1/webhooks/test', body: { event: 'charge.completed' }, idempotencyKey: randomUUID() })
    expect(await res.json()).toMatchObject({ delivered: false, status_code: 418, response_body: 'ok' })
    expect(merchantVerifies(s.m.webhookSecret, s.received[0]!)).toBe(true)
    expect(JSON.parse(s.received[0]!.body)).toMatchObject({ event: 'charge.completed', test: true })
    // Mainnet rules: http to localhost is refused before anything is sent.
    const strict = createApp({ prisma, merchantApi: { prisma, secrets, networks: [], testnet: false } })
    const refused = await signedRequest(strict, { merchantId: s.m.merchantId, secret: s.m.apiSecret, method: 'POST', path: '/v1/webhooks/test', body: { event: 'charge.completed' } })
    expect(refused.status).toBe(400)
    expect(s.received).toHaveLength(1)
  })

  test('deliveries list and retry, scoped to the merchant', async () => {
    const s = await setup(() => 500)
    const other = await setup()
    const id = (await s.emit())!
    await s.dispatcher.deliverOne(id)
    const app = createApp({ prisma, merchantApi: { prisma, secrets, networks: [], testnet: true } })
    const list = await (await signedRequest(app, { merchantId: s.m.merchantId, secret: s.m.apiSecret, path: '/v1/webhooks/deliveries' })).json()
    expect(list.data).toHaveLength(1)
    expect(list.data[0]).toMatchObject({ event_id: id, event: 'charge.completed', status: 'pending', attempts: [{ attempt: 1, status_code: 500 }] })
    const foreign = await signedRequest(app, { merchantId: other.m.merchantId, secret: other.m.apiSecret, method: 'POST', path: `/v1/webhooks/deliveries/${id}/retry` })
    expect(foreign.status).toBe(404)
    const mine = await signedRequest(app, { merchantId: s.m.merchantId, secret: s.m.apiSecret, method: 'POST', path: `/v1/webhooks/deliveries/${id}/retry` })
    expect(mine.status).toBe(202)
  })
})

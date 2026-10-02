import { afterAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'

import { createApp } from '../app'
import { createPrisma } from '../db'
import { createMerchant } from '../merchants/merchants'
import { createSecrets } from './secrets'
import { signedRequest } from './test-client'

// Request signing, api-spec §2.
const prisma = createPrisma(Bun.env.DATABASE_URL!)
afterAll(() => prisma.$disconnect())

const secrets = createSecrets(randomBytes(32).toString('base64'))
const app = createApp({ prisma, merchantApi: { prisma, secrets, networks: [] } })

async function merchant() {
  return createMerchant(prisma, secrets, { name: 'auth test vpn' })
}

describe('merchant API authentication', () => {
  test('a correctly signed request passes', async () => {
    const m = await merchant()
    const res = await signedRequest(app, { merchantId: m.merchantId, secret: m.apiSecret, path: '/v1/ping' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true, merchant_id: m.merchantId })
  })

  test('no signature, a wrong secret, or another merchant id: the same 401', async () => {
    const m = await merchant()
    const other = await merchant()
    const unsigned = await app.request('/v1/ping')
    const wrongSecret = await signedRequest(app, { merchantId: m.merchantId, secret: other.apiSecret, path: '/v1/ping' })
    const wrongMerchant = await signedRequest(app, { merchantId: other.merchantId, secret: m.apiSecret, path: '/v1/ping' })
    const unknown = await signedRequest(app, { merchantId: '00000000-0000-4000-8000-000000000000', secret: m.apiSecret, path: '/v1/ping' })
    const webhookSecret = await signedRequest(app, { merchantId: m.merchantId, secret: m.webhookSecret, path: '/v1/ping' })
    for (const res of [unsigned, wrongSecret, wrongMerchant, unknown, webhookSecret]) {
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: { code: 'invalid_signature', message: 'Missing or invalid request signature' } })
    }
  })

  test('a request more than 5 minutes off is refused', async () => {
    const m = await merchant()
    const now = Math.floor(Date.now() / 1000)
    for (const ts of [now - 301, now + 301]) {
      const res = await signedRequest(app, { merchantId: m.merchantId, secret: m.apiSecret, path: '/v1/ping', timestamp: ts })
      expect(res.status).toBe(401)
      expect((await res.json()).error.code).toBe('stale_timestamp')
    }
    const edge = await signedRequest(app, { merchantId: m.merchantId, secret: m.apiSecret, path: '/v1/ping', timestamp: now - 290 })
    expect(edge.status).toBe(200)
  })

  test('a signature does not carry over to another path, method or body', async () => {
    const m = await merchant()
    const ts = String(Math.floor(Date.now() / 1000))
    const good = await signedRequest(app, { merchantId: m.merchantId, secret: m.apiSecret, path: '/v1/ping', timestamp: Number(ts) })
    expect(good.status).toBe(200)
    // Reuse the headers of a signed GET /v1/ping elsewhere.
    const sig = (await import('./secrets')).hmacHex(m.apiSecret, `${ts}.GET./v1/ping..`)
    const headers = { 'x-merchant-id': m.merchantId, 'x-timestamp': ts, 'x-signature': sig }
    expect((await app.request('/v1/ping', { headers })).status).toBe(200)
    expect((await app.request('/v1/ping?x=1', { headers })).status).toBe(401)
    expect((await app.request('/v1/ping', { method: 'DELETE', headers })).status).toBe(401)
    expect((await app.request('/v1/ping', { method: 'POST', headers, body: '{}' })).status).toBe(401)
  })

  test('a revoked key and a key from another master key are refused', async () => {
    const m = await merchant()
    await prisma.merchantKey.updateMany({ where: { merchantId: m.merchantId, purpose: 'api' }, data: { revokedAt: new Date() } })
    expect((await signedRequest(app, { merchantId: m.merchantId, secret: m.apiSecret, path: '/v1/ping' })).status).toBe(401)

    const n = await merchant()
    const otherMaster = createApp({ prisma, merchantApi: { prisma, secrets: createSecrets(randomBytes(32).toString('base64')), networks: [] } })
    expect((await signedRequest(otherMaster, { merchantId: n.merchantId, secret: n.apiSecret, path: '/v1/ping' })).status).toBe(401)
  })

  test('a key whose stored fingerprint does not match is refused', async () => {
    const m = await merchant()
    await prisma.merchantKey.updateMany({ where: { merchantId: m.merchantId, purpose: 'api' }, data: { fingerprint: '0000000000000000' } })
    expect((await signedRequest(app, { merchantId: m.merchantId, secret: m.apiSecret, path: '/v1/ping' })).status).toBe(401)
  })

  test('the Idempotency-Key is signed: a captured POST cannot be replayed under a fresh key', async () => {
    const m = await merchant()
    const ts = Math.floor(Date.now() / 1000)
    const ok = await signedRequest(app, { merchantId: m.merchantId, secret: m.apiSecret, method: 'POST', path: '/v1/ping', body: {}, timestamp: ts, idempotencyKey: 'k1' })
    expect(ok.status).toBe(404) // signed fine; no such POST route
    // The attacker has the captured request (signature for key k1), not the secret.
    const replay = await app.request('/v1/ping', {
      method: 'POST',
      headers: {
        'x-merchant-id': m.merchantId,
        'x-timestamp': String(ts),
        'x-signature': (await import('./secrets')).hmacHex(m.apiSecret, `${ts}.POST./v1/ping.k1.{}`),
        'idempotency-key': 'k2',
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(replay.status).toBe(401)
  })

  test('nothing secret is stored', async () => {
    const m = await merchant()
    const rows = JSON.stringify(await prisma.merchantKey.findMany({ where: { merchantId: m.merchantId } }))
    expect(rows).not.toContain(m.apiSecret)
    expect(rows).not.toContain(m.webhookSecret)
    expect(rows).not.toContain(m.apiSecret.slice(3, 20))
  })
})

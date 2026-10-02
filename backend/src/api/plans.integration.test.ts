import { afterAll, describe, expect, test } from 'bun:test'
import { randomBytes, randomUUID } from 'node:crypto'

import { createApp } from '../app'
import { loadNetworks } from '../chains/networks'
import { createPrisma } from '../db'
import { createMerchant } from '../merchants/merchants'
import { createSecrets } from './secrets'
import { signedRequest } from './test-client'

// Plans and idempotency, api-spec §1, §3.1.
const prisma = createPrisma(Bun.env.DATABASE_URL!)
afterAll(() => prisma.$disconnect())

const secrets = createSecrets(randomBytes(32).toString('base64'))
const networks = loadNetworks({}) // polygon-amoy, bsc-testnet: config only, no RPC is called
// One merchant makes more than 10 creations a minute in some tests: limits are tested elsewhere.
const app = createApp({ prisma, merchantApi: { prisma, secrets, networks, rateLimits: { createsPerMinute: 1000 } } })

async function client() {
  const m = await createMerchant(prisma, secrets, { name: 'plans test vpn' })
  const call = (method: string, path: string, body?: unknown, idempotencyKey?: string) =>
    signedRequest(app, { merchantId: m.merchantId, secret: m.apiSecret, method, path, body, idempotencyKey })
  const post = (path: string, body: unknown, key: string = randomUUID()) => call('POST', path, body, key)
  return { ...m, call, post }
}

// Prisma queries are lazy thenables; bun's `rejects` needs a real promise.
const run = (q: PromiseLike<unknown>) => Promise.resolve(q)

const minimal = { name: 'VPN Premium', amount: '4.00', currency: 'USD', period: 'monthly' }

describe('POST /v1/plans', () => {
  test('three fields are enough; the answer shows what the customer pays and the merchant gets', async () => {
    const m = await client()
    const res = await m.post('/v1/plans', minimal)
    expect(res.status).toBe(201)
    const plan = await res.json()
    expect(plan.plan_id).toMatch(/^pl_[0-9a-f]{32}$/)
    expect(plan).toMatchObject({ name: 'VPN Premium', amount: '4.00', period: 'monthly', fee_bearer: 'customer', max_charges: null, retry_days: 3, status: 'active' })
    expect(plan.networks.sort()).toEqual(['bsc', 'polygon'])
    expect(plan.pricing).toHaveLength(2)
    for (const p of plan.pricing) {
      expect(p).toMatchObject({ token: 'USDT', customer_pays: '4.12', merchant_receives: '4.00', breakdown: { price: '4.00', commission: '0.02', transaction_fee: '0.10' } })
    }
  })

  test('merchant pays the fees; commission is rounded up to a cent', async () => {
    const m = await client()
    const plan = await (await m.post('/v1/plans', { ...minimal, amount: '4.99', fee_bearer: 'merchant', networks: ['polygon'] })).json()
    expect(plan.pricing).toEqual([
      { network: 'polygon', token: 'USDT', customer_pays: '4.99', merchant_receives: '4.86', breakdown: { price: '4.99', commission: '0.03', transaction_fee: '0.10' } },
    ])
  })

  test('the same Idempotency-Key returns the same plan and creates nothing new', async () => {
    const m = await client()
    const key = randomUUID()
    const first = await m.post('/v1/plans', minimal, key)
    const again = await m.post('/v1/plans', minimal, key)
    expect(again.status).toBe(201)
    expect(again.headers.get('idempotent-replayed')).toBe('true')
    expect((await again.json()).plan_id).toBe((await first.json()).plan_id)
    expect(await prisma.plan.count({ where: { merchantId: m.merchantId } })).toBe(1)
  })

  test('ten concurrent requests with one key create one plan', async () => {
    const m = await client()
    const key = randomUUID()
    const answers = await Promise.all(Array.from({ length: 10 }, () => m.post('/v1/plans', minimal, key)))
    const ids = new Set(await Promise.all(answers.map(async (r) => (await r.json()).plan_id)))
    expect(answers.map((r) => r.status)).toEqual(Array(10).fill(201))
    expect(ids.size).toBe(1)
    expect(await prisma.plan.count({ where: { merchantId: m.merchantId } })).toBe(1)
  })

  test('the same key with another body is a 409; keys are per merchant', async () => {
    const m = await client()
    const other = await client()
    const key = randomUUID()
    await m.post('/v1/plans', minimal, key)
    const conflict = await m.post('/v1/plans', { ...minimal, amount: '5.00' }, key)
    expect(conflict.status).toBe(409)
    expect((await conflict.json()).error.code).toBe('idempotency_conflict')
    expect((await other.post('/v1/plans', minimal, key)).status).toBe(201)
  })

  test('a refused request is not remembered: fixed and repeated with the same key, it passes', async () => {
    const m = await client()
    const key = randomUUID()
    expect((await m.post('/v1/plans', { ...minimal, amount: '4.001' }, key)).status).toBe(400)
    // Same key, different (now valid) body: nothing was stored for the refusal.
    expect((await m.post('/v1/plans', minimal, key)).status).toBe(201)
  })

  test('POST without Idempotency-Key is refused', async () => {
    const m = await client()
    const res = await m.call('POST', '/v1/plans', minimal)
    expect(res.status).toBe(400)
    expect(await prisma.plan.count({ where: { merchantId: m.merchantId } })).toBe(0)
  })

  test('bad input: 400; a business rule: 422 with a stable code', async () => {
    const m = await client()
    const cases: [unknown, number, string][] = [
      [{ ...minimal, amount: 4 }, 400, 'invalid_request'],
      [{ ...minimal, amount: '-4.00' }, 400, 'invalid_request'],
      [{ ...minimal, currency: 'EUR' }, 400, 'invalid_request'],
      [{ ...minimal, period: 'custom', period_custom_seconds: 60 }, 400, 'invalid_request'],
      [{ ...minimal, period_custom_seconds: 86_400 }, 400, 'invalid_request'],
      [{ ...minimal, unknown_field: 1 }, 400, 'invalid_request'],
      [{ ...minimal, max_charges: 0 }, 400, 'invalid_request'],
      [{ ...minimal, networks: ['solana'] }, 422, 'network_not_available'],
      [{ ...minimal, tokens: ['USDC'] }, 422, 'no_payment_options'],
      [{ ...minimal, amount: '0.10', fee_bearer: 'merchant' }, 422, 'price_too_low'],
      [{ ...minimal, amount: '0.10' }, 422, 'amount_above_cap'],
      [{ ...minimal, retry_days: 6 }, 422, 'retry_days_too_long'], // monthly, tolerance 5 days: at most 5
      [{ ...minimal, period: 'daily', retry_days: 1 }, 422, 'retry_days_too_long'],
      [{ ...minimal, retry_days: -1 }, 400, 'invalid_request'],
      ['not json', 400, 'invalid_request'],
    ]
    for (const [body, status, code] of cases) {
      const res = await m.post('/v1/plans', body)
      expect({ body, status: res.status, code: (await res.json()).error?.code }).toEqual({ body, status, code })
    }
    expect(await prisma.plan.count({ where: { merchantId: m.merchantId } })).toBe(0)
  })

  test('a custom period of one day is accepted (the sandbox shortcut, api-spec §6)', async () => {
    const m = await client()
    const res = await m.post('/v1/plans', { ...minimal, period: 'custom', period_custom_seconds: 86_400 })
    expect(res.status).toBe(201)
    const daily = await res.json()
    expect(daily.period_custom_seconds).toBe(86_400)
    expect(daily.retry_days).toBe(0) // no room for retries in a one-day period (ADR 0008)
  })
})

describe('reading, editing, archiving', () => {
  test('a merchant sees only its own plans', async () => {
    const m = await client()
    const other = await client()
    const plan = await (await m.post('/v1/plans', minimal)).json()
    expect((await other.call('GET', `/v1/plans/${plan.plan_id}`)).status).toBe(404)
    expect((await other.call('PATCH', `/v1/plans/${plan.plan_id}`, { name: 'x' })).status).toBe(404)
    expect((await other.call('DELETE', `/v1/plans/${plan.plan_id}`)).status).toBe(404)
    expect((await (await other.call('GET', '/v1/plans')).json()).data).toEqual([])
    expect((await m.call('GET', `/v1/plans/${plan.plan_id}`)).status).toBe(200)
  })

  test('PATCH changes name and metadata only', async () => {
    const m = await client()
    const plan = await (await m.post('/v1/plans', minimal)).json()
    const ok = await m.call('PATCH', `/v1/plans/${plan.plan_id}`, { name: 'VPN Gold', metadata: { tariff_id: 'gold' } })
    expect(await ok.json()).toMatchObject({ name: 'VPN Gold', metadata: { tariff_id: 'gold' }, amount: '4.00' })
    expect((await m.call('PATCH', `/v1/plans/${plan.plan_id}`, { amount: '1.00' })).status).toBe(400)
  })

  test('DELETE archives once; the list hides archived plans unless asked', async () => {
    const m = await client()
    const plan = await (await m.post('/v1/plans', minimal)).json()
    const [a, b] = await Promise.all([m.call('DELETE', `/v1/plans/${plan.plan_id}`), m.call('DELETE', `/v1/plans/${plan.plan_id}`)])
    expect([a.status, b.status]).toEqual([200, 200])
    const archived = await a.json()
    expect(archived.status).toBe('archived')
    expect((await b.json()).archived_at).toBe(archived.archived_at)
    expect((await (await m.call('GET', '/v1/plans')).json()).data).toEqual([])
    expect((await (await m.call('GET', '/v1/plans?include_archived=true')).json()).data).toHaveLength(1)
  })

  test('the list pages', async () => {
    const m = await client()
    for (let i = 0; i < 3; i++) await m.post('/v1/plans', { ...minimal, name: `p${i}` })
    const first = await (await m.call('GET', '/v1/plans?limit=2')).json()
    expect(first.data).toHaveLength(2)
    expect(first.has_more).toBe(true)
    const second = await (await m.call('GET', `/v1/plans?limit=2&cursor=${first.next_cursor}`)).json()
    expect(second.data).toHaveLength(1)
    expect(second.has_more).toBe(false)
  })
})

describe('database guards', () => {
  test('a plan price, period or tariff cannot be changed, and plans are not deleted', async () => {
    const m = await client()
    const plan = await (await m.post('/v1/plans', minimal)).json()
    await expect(run(prisma.plan.update({ where: { id: plan.plan_id }, data: { priceCents: 100n } }))).rejects.toThrow()
    await expect(run(prisma.plan.update({ where: { id: plan.plan_id }, data: { feeBearer: 'merchant' } }))).rejects.toThrow()
    await expect(run(prisma.plan.delete({ where: { id: plan.plan_id } }))).rejects.toThrow()
    await expect(run(prisma.planPrice.updateMany({ where: { planId: plan.plan_id }, data: { amount: '1' } }))).rejects.toThrow()
    await expect(run(prisma.planPrice.deleteMany({ where: { planId: plan.plan_id } }))).rejects.toThrow()
    await prisma.plan.update({ where: { id: plan.plan_id }, data: { archivedAt: new Date() } })
    await expect(run(prisma.plan.update({ where: { id: plan.plan_id }, data: { archivedAt: null } }))).rejects.toThrow()
  })

  test('a split that does not add up is refused by the database', async () => {
    const m = await client()
    const plan = await (await m.post('/v1/plans', minimal)).json()
    const row = { planId: plan.plan_id, network: 'x', token: 'USDT', tokenAddress: '0x', decimals: 6, price: '4000000', commission: '20000', transactionFee: '100000', cap: '8000000' }
    await expect(run(prisma.planPrice.create({ data: { ...row, amount: '4120001', merchantCredit: '4000000' } }))).rejects.toThrow()
    await expect(run(prisma.planPrice.create({ data: { ...row, network: 'y', amount: '9120000', merchantCredit: '9000000' } }))).rejects.toThrow()
  })

  test('a stored idempotent answer is never rewritten', async () => {
    const m = await client()
    const key = randomUUID()
    await m.post('/v1/plans', minimal, key)
    await expect(run(prisma.idempotencyRecord.update({ where: { merchantId_key: { merchantId: m.merchantId, key } }, data: { status: 500 } }))).rejects.toThrow()
  })
})

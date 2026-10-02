import { afterAll, describe, expect, test } from 'bun:test'
import { randomBytes, randomUUID } from 'node:crypto'

import { createApp } from '../app'
import { loadNetworks } from '../chains/networks'
import { createPrisma } from '../db'
import { createMerchant } from '../merchants/merchants'
import { createSecrets } from './secrets'
import { signedRequest } from './test-client'

// GET /networks and rate limits, api-spec §3.5, §5.
const prisma = createPrisma(Bun.env.DATABASE_URL!)
afterAll(() => prisma.$disconnect())
const secrets = createSecrets(randomBytes(32).toString('base64'))
const networks = loadNetworks({})

describe('service routes', () => {
  test('GET /networks: chains, tokens, tariff, paused when halted', async () => {
    const app = createApp({ prisma, merchantApi: { prisma, secrets, networks } })
    const m = await createMerchant(prisma, secrets, { name: 'svc' })
    const get = async () => (await signedRequest(app, { merchantId: m.merchantId, secret: m.apiSecret, path: '/v1/networks' })).json()
    const before = await get()
    expect(before.networks).toContainEqual({
      network: 'bsc',
      testnet: true,
      status: 'active',
      tokens: [{ token: 'USDT', decimals: 6 }],
      commission_percent: '0.5',
      transaction_fee: '0.10',
      min_period_seconds: 86_400,
    })
    await prisma.chainHalt.create({ data: { network: 'bsc-testnet', reason: 'test', details: {} } })
    try {
      expect((await get()).networks.find((n: { network: string }) => n.network === 'bsc').status).toBe('paused')
    } finally {
      await prisma.chainHalt.delete({ where: { network: 'bsc-testnet' } })
    }
  })

  test('rate limits: 100 a minute, 10 creations, per merchant, with headers; the next minute is fresh', async () => {
    let now = 1_800_000_000
    const app = createApp({ prisma, merchantApi: { prisma, secrets, networks, now: () => now } })
    const m = await createMerchant(prisma, secrets, { name: 'rl' })
    const other = await createMerchant(prisma, secrets, { name: 'rl2' })
    const req = (who = m, method = 'GET', path = '/v1/ping', body?: unknown) =>
      signedRequest(app, { merchantId: who.merchantId, secret: who.apiSecret, method, path, body, timestamp: now, idempotencyKey: method === 'POST' ? randomUUID() : undefined })
    const plan = { name: 'p', amount: '4.00', period: 'monthly' }
    for (let i = 0; i < 10; i++) expect((await req(m, 'POST', '/v1/plans', plan)).status).toBe(201)
    const eleventh = await req(m, 'POST', '/v1/plans', plan)
    expect(eleventh.status).toBe(429)
    expect(eleventh.headers.get('x-ratelimit-limit')).toBe('10')
    expect((await eleventh.json()).error.code).toBe('rate_limited')
    // Reads still pass, up to 100 in all.
    const read = await req()
    expect(read.status).toBe(200)
    expect(read.headers.get('x-ratelimit-limit')).toBe('100')
    // 10 creations + this read; the refused eleventh is not counted.
    expect(read.headers.get('x-ratelimit-remaining')).toBe('89')
    for (let i = 0; i < 89; i++) await req()
    expect((await req()).status).toBe(429)
    expect((await req(other)).status).toBe(200)
    now += 60
    expect((await req()).status).toBe(200)
    expect((await req(m, 'POST', '/v1/plans', plan)).status).toBe(201)
  })
})

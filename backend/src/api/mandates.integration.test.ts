import { afterAll, describe, expect, test } from 'bun:test'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

import { createApp } from '../app'
import { createMandateProcessor } from '../billing/mandates'
import type { ChainAdapter } from '../chains/adapter'
import { loadNetworks, type EvmNetwork, type NetworkId } from '../chains/networks'
import { createPrisma } from '../db'
import { createMerchant } from '../merchants/merchants'
import { createSecrets } from './secrets'
import { signedRequest } from './test-client'

// Mandates: sign_url, binding the on-chain mandate (mandate-contract-spec §6a, rules 4-5), cancel.
const prisma = createPrisma(Bun.env.DATABASE_URL!)
afterAll(() => prisma.$disconnect())
const run = (q: PromiseLike<unknown>) => Promise.resolve(q)

const secrets = createSecrets(randomBytes(32).toString('base64'))
const day = 86_400
const PAYER = '0x00000000000000000000000000000000000000Ef'

/** Each test gets its own network id: chain events and the processor never see another test's rows. */
async function setup(opts: { adapter?: Partial<ChainAdapter> } = {}) {
  const base = loadNetworks({})[0]!
  const network = { ...base, id: `t-${randomUUID().slice(0, 8)}` as NetworkId } as EvmNetwork
  const token = network.tokens.USDT!.address
  const chains = new Map<string, { adapter: ChainAdapter }>()
  if (opts.adapter) chains.set(network.id, { adapter: opts.adapter as ChainAdapter })
  const app = createApp({ prisma, merchantApi: { prisma, secrets, networks: [network], chains, checkoutBaseUrl: 'https://pay.test/m/' } })
  const m = await createMerchant(prisma, secrets, { name: 'mandates test vpn' })
  const call = (method: string, path: string, body?: unknown) =>
    signedRequest(app, { merchantId: m.merchantId, secret: m.apiSecret, method, path, body, idempotencyKey: method === 'POST' ? randomUUID() : undefined })
  const plan = await (await call('POST', '/v1/plans', { name: 'VPN', amount: '4.00', currency: 'USD', period: 'monthly', max_charges: 12 })).json()
  const processor = createMandateProcessor({ prisma, networks: [network], checkoutBaseUrl: 'https://pay.test/m/', log: () => {} })
  let block = 1n

  /** A final MandateCreated, as the confirmation service would have stored it. */
  async function created(checkoutRef: string, terms: Partial<Record<string, string | number>> = {}, seenAt = new Date()) {
    const tx = `0x${randomUUID().replaceAll('-', '')}`
    const chainId = String(1000 + Number(block))
    await prisma.chainEvent.create({
      data: {
        network: network.id,
        eventId: `${tx}:0`,
        blockHash: `0xb${block}`,
        blockNumber: block++,
        txHash: tx,
        kind: 'mandate_created',
        status: 'final',
        mandateId: chainId,
        token,
        seenAt,
        payload: {
          kind: 'mandate_created',
          mandateId: chainId,
          payer: PAYER,
          token,
          price: '4000000',
          capPerPeriod: '8000000',
          period: 25 * day,
          maxCycles: 12,
          expiry: 2_000_000_000,
          checkoutRef,
          ...terms,
        },
      },
    })
    return chainId
  }

  async function cancelledOnChain(chainMandateId: string) {
    const tx = `0x${randomUUID().replaceAll('-', '')}`
    await prisma.chainEvent.create({
      data: { network: network.id, eventId: `${tx}:0`, blockHash: `0xb${block}`, blockNumber: block++, txHash: tx, kind: 'mandate_cancelled', status: 'final', mandateId: chainMandateId, payload: { kind: 'mandate_cancelled', mandateId: chainMandateId } },
    })
  }

  const newMandate = async (extra: Record<string, unknown> = {}) => {
    const res = await call('POST', '/v1/mandates', { plan_id: plan.plan_id, customer_ref: 'tg_1', network: 'polygon', ...extra })
    return { res, body: await res.json() }
  }
  const refOf = async (id: string) => (await prisma.mandate.findUniqueOrThrow({ where: { id } })).checkoutRef
  const events = (type?: string) => prisma.webhookEvent.findMany({ where: { merchantId: m.merchantId, ...(type ? { type } : {}) }, orderBy: { createdAt: 'asc' } })

  return { network, app, call, plan, processor, created, cancelledOnChain, newMandate, refOf, events, merchant: m }
}

describe('POST /v1/mandates', () => {
  test('creates a pending mandate with a sign_url; the chain sees only a hash of the link', async () => {
    const s = await setup()
    const { res, body } = await s.newMandate({ success_url: 'https://t.me/mybot', metadata: { user_id: '123' } })
    expect(res.status).toBe(201)
    expect(body).toMatchObject({ status: 'pending', network: 'polygon', token: 'USDT', customer_ref: 'tg_1', charges_done: 0, max_charges: 12, payer_address: null, next_charge_at: null })
    expect(body.mandate_id).toMatch(/^md_[0-9a-f]{32}$/)
    const token = body.sign_url.replace('https://pay.test/m/', '')
    expect(token.length).toBeGreaterThanOrEqual(24)
    const row = await prisma.mandate.findUniqueOrThrow({ where: { id: body.mandate_id } })
    expect(row.checkoutRef).toBe(`0x${createHash('sha256').update(`loply:checkout:${token}`).digest('hex')}`)
    // Monthly plan, default tolerance 5 days: the on-chain period must be 25 days (ADR 0002).
    expect(row).toMatchObject({ expectedPeriod: 25 * day, expectedMaxCycles: 12 })
    expect(row.expectedPrice!.toFixed(0)).toBe('4000000')
    expect(row.expectedCap!.toFixed(0)).toBe('8000000')
    expect(Date.parse(body.expires_at) - Date.now()).toBeGreaterThan(23 * 3600 * 1000)
  })

  test('refusals: unknown or archived plan, network outside the plan, bad URL', async () => {
    const s = await setup()
    const other = await setup()
    expect((await s.newMandate({ plan_id: other.plan.plan_id })).res.status).toBe(404)
    expect((await s.newMandate({ network: 'solana' })).body.error.code).toBe('network_not_available')
    expect((await s.newMandate({ network: 'bsc' })).body.error.code).toBe('network_not_available')
    expect((await s.newMandate({ token: 'USDC' })).body.error.code).toBe('token_not_in_plan')
    expect((await s.newMandate({ success_url: 'http://t.me/x' })).res.status).toBe(400)
    expect((await s.newMandate({ retry_days: 6 })).body.error.code).toBe('retry_days_too_long')
    expect((await s.newMandate({ retry_days: 0 })).body.retry_days).toBe(0)
    await s.call('DELETE', `/v1/plans/${s.plan.plan_id}`)
    expect((await s.newMandate()).body.error.code).toBe('plan_archived')
  })
})

describe('binding the on-chain mandate', () => {
  test('matching terms: active, first charge due now, one mandate.activated', async () => {
    const s = await setup()
    const { body } = await s.newMandate()
    const chainId = await s.created(await s.refOf(body.mandate_id))
    expect(await s.processor.processNetwork(s.network.id)).toEqual({ activated: 1 })
    const row = await prisma.mandate.findUniqueOrThrow({ where: { id: body.mandate_id } })
    expect(row).toMatchObject({ status: 'active', payerAddress: PAYER, chargesDone: 0 })
    expect(row.chainMandateId!.toFixed(0)).toBe(chainId)
    expect(Math.abs(row.nextChargeAt!.getTime() - Date.now())).toBeLessThan(10_000)
    const evts = await s.events()
    expect(evts.map((e) => e.type)).toEqual(['mandate.activated'])
    const sent = JSON.parse(evts[0]!.body)
    expect(sent).toMatchObject({ event: 'mandate.activated', event_id: evts[0]!.id, data: { mandate_id: body.mandate_id, status: 'active', payer_address: PAYER } })
    // Ten more runs: nothing new.
    for (let i = 0; i < 10; i++) expect(await s.processor.processNetwork(s.network.id)).toEqual({})
    expect(await s.events()).toHaveLength(1)
  })

  test('any term off: nothing binds; the first mandate with the full terms wins', async () => {
    const s = await setup()
    const { body } = await s.newMandate()
    const ref = await s.refOf(body.mandate_id)
    await s.created(ref, { price: '3990000' })
    await s.created(ref, { capPerPeriod: '8000001' }) // above two prices
    await s.created(ref, { capPerPeriod: '4119999' }) // below what one charge takes
    await s.created(ref, { period: 24 * day })
    await s.created(ref, { period: 60 * day })
    await s.created(ref, { maxCycles: 0 })
    await s.created(ref, { token: '0x00000000000000000000000000000000000000Aa' })
    await s.created(ref, { expiry: Math.floor(Date.now() / 1000) + 3600 }) // a front-runner's short mandate
    const good = await s.created(ref, { capPerPeriod: '4120000' }) // the payer may choose a lower cap
    const late = await s.created(ref)
    expect(await s.processor.processNetwork(s.network.id)).toEqual({
      'terms_mismatch:price': 1,
      'terms_mismatch:cap': 2,
      'terms_mismatch:period': 2,
      'terms_mismatch:max_cycles': 1,
      'terms_mismatch:token': 1,
      'terms_mismatch:expiry': 1,
      activated: 1,
      'not_pending:active': 1,
    })
    const row = await prisma.mandate.findUniqueOrThrow({ where: { id: body.mandate_id } })
    expect(row.chainMandateId!.toFixed(0)).toBe(good)
    expect(late).not.toBe(good)
    expect(await s.events('mandate.activated')).toHaveLength(1)
  })

  test('a mandate seen after the link expired does not bind; an unknown checkoutRef binds nothing', async () => {
    const s = await setup()
    const { body } = await s.newMandate()
    await s.created(await s.refOf(body.mandate_id), {}, new Date(Date.now() + 25 * 3600 * 1000))
    await s.created(`0x${'ab'.repeat(32)}`)
    expect(await s.processor.processNetwork(s.network.id)).toEqual({ link_expired: 1, no_order: 1 })
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: body.mandate_id } })).status).toBe('pending')
    // Expired links are closed by the sweeper an hour after expiry.
    expect(await s.processor.expireLinks(new Date(Date.now() + 26 * 3600 * 1000))).toBeGreaterThanOrEqual(1)
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: body.mandate_id } })).status).toBe('expired')
  })

  test('a mandate of another network with the same checkoutRef does not bind', async () => {
    const s = await setup()
    const other = await setup()
    const { body } = await s.newMandate()
    await other.created(await s.refOf(body.mandate_id))
    expect(await other.processor.processNetwork(other.network.id)).toEqual({ no_order: 1 })
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: body.mandate_id } })).status).toBe('pending')
  })

  test('two processors at once: one activation, one webhook', async () => {
    const s = await setup()
    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const { body } = await s.newMandate({ customer_ref: `tg_${i}` })
      ids.push(body.mandate_id)
      await s.created(await s.refOf(body.mandate_id))
    }
    await Promise.all([s.processor.processNetwork(s.network.id), s.processor.processNetwork(s.network.id), s.processor.processNetwork(s.network.id)])
    expect(await prisma.mandate.count({ where: { id: { in: ids }, status: 'active' } })).toBe(5)
    expect(await s.events('mandate.activated')).toHaveLength(5)
  })
})

describe('cancelling', () => {
  test('by the payer on chain: cancelled, one mandate.cancelled', async () => {
    const s = await setup()
    const { body } = await s.newMandate()
    const chainId = await s.created(await s.refOf(body.mandate_id))
    await s.processor.processNetwork(s.network.id)
    await s.cancelledOnChain(chainId)
    await s.cancelledOnChain(chainId)
    expect(await s.processor.processNetwork(s.network.id)).toEqual({ cancelled: 1, 'not_active:cancelled': 1 })
    expect(await prisma.mandate.findUniqueOrThrow({ where: { id: body.mandate_id } })).toMatchObject({ status: 'cancelled', cancelledBy: 'payer_onchain', nextChargeAt: null })
    expect((await s.events()).map((e) => e.type)).toEqual(['mandate.activated', 'mandate.cancelled'])
  })

  test('by the merchant: only in the backend; a repeat is harmless; a later signature binds nothing', async () => {
    const s = await setup()
    const active = (await s.newMandate()).body
    await s.created(await s.refOf(active.mandate_id))
    await s.processor.processNetwork(s.network.id)
    const first = await s.call('DELETE', `/v1/mandates/${active.mandate_id}`)
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({ status: 'cancelled', cancelled_by: 'merchant', next_charge_at: null })
    expect((await s.call('DELETE', `/v1/mandates/${active.mandate_id}`)).status).toBe(200)
    expect(await s.events('mandate.cancelled')).toHaveLength(1)

    const pending = (await s.newMandate()).body
    expect((await s.call('DELETE', `/v1/mandates/${pending.mandate_id}`)).status).toBe(200)
    await s.created(await s.refOf(pending.mandate_id))
    expect(await s.processor.processNetwork(s.network.id)).toEqual({ 'not_pending:cancelled': 1 })
    // A pending link nobody signed: no webhook.
    expect(await s.events('mandate.cancelled')).toHaveLength(1)
  })

  test("another merchant's mandate is not found", async () => {
    const s = await setup()
    const other = await setup()
    const { body } = await s.newMandate()
    expect((await other.call('DELETE', `/v1/mandates/${body.mandate_id}`)).status).toBe(404)
    expect((await other.call('GET', `/v1/mandates/${body.mandate_id}`)).status).toBe(404)
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: body.mandate_id } })).status).toBe('pending')
  })
})

describe('reading', () => {
  test('GET shows live chain state; a silent chain gives onchain: null, not an error', async () => {
    let up = true
    const s = await setup({
      adapter: {
        getMandate: async (ref) => {
          if (!up) throw new Error('down')
          return { ref, capPerPeriod: 8_000_000n, chargedInWindow: 4_120_000n, status: 'active', expiry: 2_000_000_000, blockNumber: 77n } as never
        },
        payerFunds: async () => ({ balance: 3_000_000n, allowance: 36_810_000n, blockNumber: 77n }),
      },
    })
    const { body } = await s.newMandate()
    await s.created(await s.refOf(body.mandate_id))
    await s.processor.processNetwork(s.network.id)
    const got = await (await s.call('GET', `/v1/mandates/${body.mandate_id}`)).json()
    expect(got.onchain).toEqual({
      status: 'active',
      balance_sufficient: false,
      allowance_remaining: '36.81',
      cap_per_period: '8.00',
      charged_this_period: '4.12',
      expires_at: '2033-05-18T03:33:20.000Z',
      block_number: '77',
    })
    up = false
    expect((await (await s.call('GET', `/v1/mandates/${body.mandate_id}`)).json()).onchain).toBeNull()
  })

  test('list filters by status and customer_ref', async () => {
    const s = await setup()
    const a = (await s.newMandate({ customer_ref: 'tg_a' })).body
    await s.newMandate({ customer_ref: 'tg_b' })
    await s.call('DELETE', `/v1/mandates/${a.mandate_id}`)
    const cancelled = await (await s.call('GET', '/v1/mandates?status=cancelled')).json()
    expect(cancelled.data.map((m: { mandate_id: string }) => m.mandate_id)).toEqual([a.mandate_id])
    expect((await (await s.call('GET', '/v1/mandates?customer_ref=tg_b')).json()).data).toHaveLength(1)
    expect((await s.call('GET', '/v1/mandates?status=bogus')).status).toBe(400)
  })
})

describe('database guards', () => {
  test('binding and terms are frozen; a final status is final', async () => {
    const s = await setup()
    const { body } = await s.newMandate()
    await s.created(await s.refOf(body.mandate_id))
    await s.processor.processNetwork(s.network.id)
    const id = body.mandate_id
    await expect(run(prisma.mandate.update({ where: { id }, data: { chainMandateId: '999' } }))).rejects.toThrow()
    await expect(run(prisma.mandate.update({ where: { id }, data: { payerAddress: '0x1' } }))).rejects.toThrow()
    await expect(run(prisma.mandate.update({ where: { id }, data: { expectedCap: '1' } }))).rejects.toThrow()
    await expect(run(prisma.mandate.update({ where: { id }, data: { chargesDone: -1 } }))).rejects.toThrow()
    await expect(run(prisma.mandate.delete({ where: { id } }))).rejects.toThrow()
    await s.call('DELETE', `/v1/mandates/${id}`)
    await expect(run(prisma.mandate.update({ where: { id }, data: { status: 'active' } }))).rejects.toThrow()
    await expect(run(prisma.webhookEvent.updateMany({ where: { merchantId: s.merchant.merchantId }, data: { body: '{}' } }))).rejects.toThrow()
  })

  test('an active mandate must be bound', async () => {
    const s = await setup()
    const { body } = await s.newMandate()
    await expect(run(prisma.mandate.update({ where: { id: body.mandate_id }, data: { status: 'active' } }))).rejects.toThrow()
  })
})

/** Two networks of one merchant: polygon and bsc, each with its own id per test. */
async function setupTwo() {
  const [a, b] = loadNetworks({}).map((n) => ({ ...n, id: `t-${randomUUID().slice(0, 8)}` as NetworkId }) as EvmNetwork)
  const networks = [a!, b!]
  const app = createApp({ prisma, merchantApi: { prisma, secrets, networks, chains: new Map(), checkoutBaseUrl: 'https://pay.test/m/' } })
  const m = await createMerchant(prisma, secrets, { name: 'open network vpn' })
  const call = (method: string, path: string, body?: unknown) =>
    signedRequest(app, { merchantId: m.merchantId, secret: m.apiSecret, method, path, body, idempotencyKey: method === 'POST' ? randomUUID() : undefined })
  const plan = await (await call('POST', '/v1/plans', { name: 'VPN', amount: '4.00', currency: 'USD', period: 'monthly', max_charges: 12 })).json()
  const processor = createMandateProcessor({ prisma, networks, checkoutBaseUrl: 'https://pay.test/m/', log: () => {} })
  let block = 1n
  async function created(network: EvmNetwork, checkoutRef: string, terms: Partial<Record<string, string | number>> = {}) {
    const tx = `0x${randomUUID().replaceAll('-', '')}`
    const chainId = String(2000 + Number(block))
    const token = network.tokens.USDT!.address
    await prisma.chainEvent.create({
      data: {
        network: network.id, eventId: `${tx}:0`, blockHash: `0xb${block}`, blockNumber: block++, txHash: tx, kind: 'mandate_created', status: 'final', mandateId: chainId, token,
        payload: { kind: 'mandate_created', mandateId: chainId, payer: PAYER, token, price: '4000000', capPerPeriod: '8000000', period: 25 * day, maxCycles: 12, expiry: 2_000_000_000, checkoutRef, ...terms },
      },
    })
    return chainId
  }
  const open = async () => {
    const res = await call('POST', '/v1/mandates', { plan_id: plan.plan_id, customer_ref: 'tg_open' })
    const body = await res.json()
    return { res, body, ref: (await prisma.mandate.findUniqueOrThrow({ where: { id: body.mandate_id } })).checkoutRef }
  }
  return { a: a!, b: b!, call, plan, processor, created, open, merchant: m }
}

describe('open network: the payer picks it (ADR 0009)', () => {
  test('without network the link is created with network and token empty', async () => {
    const s = await setupTwo()
    const { res, body } = await s.open()
    expect(res.status).toBe(201)
    expect(body.network).toBeNull()
    expect(body.token).toBeNull()
    const row = await prisma.mandate.findUniqueOrThrow({ where: { id: body.mandate_id } })
    expect([row.network, row.token, row.expectedPrice, row.expectedCap]).toEqual([null, null, null, null])
    const got = await (await s.call('GET', `/v1/mandates/${body.mandate_id}`)).json()
    expect(got.onchain).toBeNull()
    const bad = await s.call('POST', '/v1/mandates', { plan_id: s.plan.plan_id, customer_ref: 'tg_x', token: 'USDT' })
    expect((await bad.json()).error.code).toBe('network_required')
  })

  test('binds on the network the payer signed, with that network frozen tariff', async () => {
    const s = await setupTwo()
    const { body, ref } = await s.open()
    await s.created(s.b, ref)
    expect(await s.processor.processNetwork(s.b.id)).toEqual({ activated: 1 })
    const row = await prisma.mandate.findUniqueOrThrow({ where: { id: body.mandate_id } })
    const offer = await prisma.planPrice.findFirstOrThrow({ where: { planId: s.plan.plan_id, network: s.b.id, token: 'USDT' } })
    expect(row.status).toBe('active')
    expect(row.network).toBe(s.b.id)
    expect(row.token).toBe('USDT')
    expect(row.expectedPrice!.toFixed(0)).toBe(offer.price.toFixed(0))
    expect(row.expectedCap!.toFixed(0)).toBe(offer.cap.toFixed(0))
    const [evt] = await prisma.webhookEvent.findMany({ where: { merchantId: s.merchant.merchantId, type: 'mandate.activated' } })
    expect(JSON.parse(evt!.body).data.network).toBe('bsc')
  })

  test('the first network wins; a later mandate on the other network binds nothing', async () => {
    const s = await setupTwo()
    const { body, ref } = await s.open()
    await s.created(s.a, ref)
    await s.created(s.b, ref)
    expect(await s.processor.processNetwork(s.a.id)).toEqual({ activated: 1 })
    expect(await s.processor.processNetwork(s.b.id)).toEqual({ 'not_pending:active': 1 })
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: body.mandate_id } })).network).toBe(s.a.id)
  })

  test('terms off for the signed network bind nothing and leave the link open', async () => {
    const s = await setupTwo()
    const { body, ref } = await s.open()
    await s.created(s.a, ref, { token: '0x000000000000000000000000000000000000dEaD' })
    await s.created(s.a, ref, { price: '3990000' })
    await s.created(s.a, ref, { capPerPeriod: '8000001' })
    expect(await s.processor.processNetwork(s.a.id)).toEqual({ 'terms_mismatch:token': 1, 'terms_mismatch:price': 1, 'terms_mismatch:cap': 1 })
    const row = await prisma.mandate.findUniqueOrThrow({ where: { id: body.mandate_id } })
    expect([row.status, row.network]).toEqual(['pending', null])
  })

  test('the database fills the network only together with binding, once', async () => {
    const s = await setupTwo()
    const { body, ref } = await s.open()
    const id = body.mandate_id
    const offer = await prisma.planPrice.findFirstOrThrow({ where: { planId: s.plan.plan_id, network: s.a.id } })
    const fill = { network: s.a.id, token: 'USDT', expectedPrice: offer.price, expectedCap: offer.cap }
    await expect(run(prisma.mandate.update({ where: { id }, data: fill }))).rejects.toThrow()
    await expect(run(prisma.mandate.update({ where: { id }, data: { network: s.a.id } }))).rejects.toThrow()
    await s.created(s.a, ref)
    await s.processor.processNetwork(s.a.id)
    await expect(run(prisma.mandate.update({ where: { id }, data: { network: s.b.id } }))).rejects.toThrow()
    await expect(run(prisma.mandate.update({ where: { id }, data: { expectedCap: offer.price } }))).rejects.toThrow()
  })

  test('a fixed-network link still binds only on its own network', async () => {
    const s = await setupTwo()
    const res = await s.call('POST', '/v1/mandates', { plan_id: s.plan.plan_id, customer_ref: 'tg_fixed', network: 'polygon' })
    const body = await res.json()
    expect(body.network).toBe('polygon')
    const ref = (await prisma.mandate.findUniqueOrThrow({ where: { id: body.mandate_id } })).checkoutRef
    await s.created(s.b, ref)
    expect(await s.processor.processNetwork(s.b.id)).toEqual({ no_order: 1 })
  })
})

describe('a redeployed contract counts mandate ids from 1 again', () => {
  test('the contract is part of the key: binding, a payer cancel and a repeat id stay apart', async () => {
    const s = await setup()
    const retired = s.network.mandates!.toLowerCase()
    const { body: oldOrder } = await s.newMandate()
    await s.created(await s.refOf(oldOrder.mandate_id), { mandateId: '5' })
    await s.processor.processNetwork(s.network.id)
    const old = await prisma.mandate.findUniqueOrThrow({ where: { id: oldOrder.mandate_id } })
    expect([old.status, old.contractAddress, old.chainMandateId?.toFixed(0)]).toEqual(['active', retired, '5'])

    // The same network now reads a new contract: its mandate 5 is another payer.
    const fresh = { ...s.network, mandates: '0x00000000000000000000000000000000000000A2' as `0x${string}` }
    const processor = createMandateProcessor({ prisma, networks: [fresh], checkoutBaseUrl: 'https://pay.test/m/', log: () => {} })
    // The new contract's payer 5 cancels before anyone is bound there: the old subscription 5 stays.
    await s.cancelledOnChain('5')
    expect(await processor.processNetwork(s.network.id)).toEqual({ no_order: 1 })
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: oldOrder.mandate_id } })).status).toBe('active')

    const { body: newOrder } = await s.newMandate()
    await s.created(await s.refOf(newOrder.mandate_id), { mandateId: '5' })
    expect(await processor.processNetwork(s.network.id)).toEqual({ activated: 1 })
    const bound = await prisma.mandate.findUniqueOrThrow({ where: { id: newOrder.mandate_id } })
    expect([bound.contractAddress, bound.chainMandateId?.toFixed(0)]).toEqual(['0x00000000000000000000000000000000000000a2', '5'])

    // MandateCancelled(5) from the new contract cancels only its own mandate 5.
    await s.cancelledOnChain('5')
    expect(await processor.processNetwork(s.network.id)).toEqual({ cancelled: 1 })
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: newOrder.mandate_id } })).status).toBe('cancelled')
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: oldOrder.mandate_id } })).status).toBe('active')
  })

  test('the database keeps the contract with the binding, lowercase, for good', async () => {
    const s = await setup()
    const { body } = await s.newMandate()
    await s.created(await s.refOf(body.mandate_id))
    await s.processor.processNetwork(s.network.id)
    const id = body.mandate_id
    await expect(run(prisma.mandate.update({ where: { id }, data: { contractAddress: '0x00000000000000000000000000000000000000a2' } }))).rejects.toThrow()
    const { body: other } = await s.newMandate()
    await expect(run(prisma.mandate.update({ where: { id: other.mandate_id }, data: { contractAddress: '0x00000000000000000000000000000000000000a2' } }))).rejects.toThrow()
  })
})

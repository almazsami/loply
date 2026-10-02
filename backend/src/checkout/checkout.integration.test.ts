import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { Address, Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import { createApp } from '../app'
import { ONE } from '../chains/evm/anvil-fixture'
import type { EvmNetwork } from '../chains/networks'
import { createPrisma } from '../db'
import { deployWorld } from '../keeper/anvil-world'
import { createCheckoutChain } from './chain'
import { createSponsor } from './sponsor'
import { createSponsorWriter } from './sponsor-writer'

// The payer's checkout API (docs/specs/checkout.md §4-§6) against the real contract on anvil: what
// the page shows, the free checks before a signature, and that the terms it hands out are exactly
// the ones the backend binds.
const prisma = createPrisma(Bun.env.DATABASE_URL!)
let d: Awaited<ReturnType<typeof deployWorld>>
beforeAll(async () => {
  d = await deployWorld(prisma, 'bsc-testnet-checkout')
})
afterAll(async () => {
  d?.f.stop()
  await prisma.$disconnect()
})

async function setup(opts: { gas?: EvmNetwork['checkoutGas']; limits?: { perIpPerMinute?: number; perLinkPerMinute?: number }; maxGrantWei?: bigint } = {}) {
  const w = await d.world()
  const network = { ...w.network, checkoutGas: opts.gas ?? w.network.checkoutGas, sponsorLimits: { ...w.network.sponsorLimits, maxGrantWei: opts.maxGrantWei ?? 10n ** 17n } }
  const app = createApp({ prisma, checkout: { prisma, networks: [network], chains: new Map([[network.id, createCheckoutChain(network)]]), limits: opts.limits } })
  const link = async (extra: Record<string, unknown> = {}) => {
    const md = await w.call('POST', '/v1/mandates', { plan_id: w.plan.plan_id, customer_ref: 'tg_page', ...extra })
    return { id: md.mandate_id as string, token: (md.sign_url as string).replace('https://pay.test/m/', '') }
  }
  const page = async (token: string) => app.request(`/checkout/${token}`)
  const check = (token: string, body: unknown) => app.request(`/checkout/${token}/check`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  /** A fresh wallet with gas; tokens on request. */
  const wallet = async (tokens = 0n) => {
    const account = privateKeyToAccount(generatePrivateKey())
    await d.f.node.testClient.setBalance({ address: account.address, value: 10n ** 18n })
    if (tokens > 0n) await d.f.node.send(d.f.node.wallet(account as never).writeContract({ address: d.f.token, abi: d.tokenAbi, functionName: 'mint', args: [account.address, tokens] } as never))
    const send = (address: Address, abi: typeof d.tokenAbi, functionName: string, args: unknown[]) =>
      d.f.node.send(d.f.node.wallet(account as never).writeContract({ address, abi, functionName, args } as never))
    return { account, send }
  }
  const gas = (token: string, body: unknown) => app.request(`/checkout/${token}/gas`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  const sponsorKey = generatePrivateKey()
  await d.f.node.testClient.setBalance({ address: privateKeyToAccount(sponsorKey).address, value: 10n ** 18n })
  const sponsor = createSponsor({ prisma, network, writer: createSponsorWriter(network, sponsorKey), log: () => {} })
  return { w, network, app, link, page, check, wallet, gas, sponsor }
}

describe('GET /checkout/{token}', () => {
  test('an unknown or malformed link is a plain 404', async () => {
    const s = await setup()
    expect((await s.page('nope')).status).toBe(404)
    expect((await s.page('A'.repeat(24))).status).toBe(404)
  })

  test('a pending link shows the tariff and exactly what to sign, nothing about any payer', async () => {
    const s = await setup()
    const { id, token } = await s.link()
    const res = await s.page(token)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json()
    expect(body.status).toBe('pending')
    expect(body.network_fixed).toBe(false)
    expect(body.plan).toMatchObject({ name: 'VPN', price: '4.00', period: 'monthly' })
    expect(body.subscription).toBeNull()
    expect(body.offers).toHaveLength(1)
    const [offer] = body.offers
    const row = await prisma.mandate.findUniqueOrThrow({ where: { id } })
    const price = await prisma.planPrice.findFirstOrThrow({ where: { planId: row.planId, network: s.network.id } })
    expect(offer).toMatchObject({ network: 'bsc', token: 'USDT', customer_pays: '4.12', gas: 'payer', available: true, contract: d.f.mandates })
    expect(offer.sign.terms).toMatchObject({
      token: d.f.token,
      price: price.price.toFixed(0),
      capPerPeriod: price.cap.toFixed(0),
      period: row.expectedPeriod,
      maxCycles: row.expectedMaxCycles,
      checkoutRef: row.checkoutRef,
    })
    expect(offer.sign.domain).toEqual({ name: 'LoplyMandates', version: '1', chainId: s.network.chainId, verifyingContract: d.f.mandates })
    expect(offer.sign.permit).toBeNull()
    expect(JSON.stringify(body)).not.toContain(token)
  })
})

describe('POST /checkout/{token}/check', () => {
  test('no tokens, no allowance: the payer is told what is missing before signing', async () => {
    const s = await setup()
    const { token } = await s.link()
    const { account } = await s.wallet()
    const res = await s.check(token, { network: 'bsc', token: 'USDT', payer: account.address })
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body).toMatchObject({ path: 'payer', needs_approve: true, balance: '0.00', customer_pays: '4.12', ready: false, mandate_nonce: '0', permit_nonce: null })
    expect(body.problems).toEqual(['insufficient_balance'])
    expect(BigInt(body.native.needed_wei)).toBeGreaterThan(0n)
  })

  test('a wallet without native coin for gas on BNB is told so', async () => {
    const s = await setup()
    const { token } = await s.link()
    const { account } = await s.wallet(10n * ONE)
    await d.f.node.testClient.setBalance({ address: account.address, value: 1n })
    const body = await (await s.check(token, { network: 'bsc', token: 'USDT', payer: account.address })).json()
    expect(body.problems).toEqual(['insufficient_gas'])
  })

  test('sponsored network with the allowance in place: nothing for the payer to pay', async () => {
    const s = await setup({ gas: 'sponsored' })
    const { token } = await s.link()
    const p = await s.wallet(10n * ONE)
    await p.send(d.f.token, d.tokenAbi, 'approve', [d.f.mandates, 2n ** 255n])
    const body = await (await s.check(token, { network: 'bsc', token: 'USDT', payer: p.account.address })).json()
    expect(body).toMatchObject({ path: 'sponsored', needs_approve: false, native: null, ready: true, problems: [] })
  })

  test('a paused contract fails the free dry run instead of burning the payer gas', async () => {
    const s = await setup()
    const { token } = await s.link()
    const { account } = await s.wallet(10n * ONE)
    await d.f.node.send(d.f.onMandates('guardian', 'pause', []))
    try {
      const body = await (await s.check(token, { network: 'bsc', token: 'USDT', payer: account.address })).json()
      expect(body.problems).toEqual(['simulation_failed:EnforcedPause'])
      expect(body.ready).toBe(false)
    } finally {
      await d.f.node.send(d.f.onMandates('admin', 'unpause', []))
    }
  })

  test('refusals: bad body, an offer outside the link, a link that is no longer pending', async () => {
    const s = await setup()
    const { id, token } = await s.link()
    const { account } = await s.wallet()
    expect((await s.check(token, { network: 'bsc' })).status).toBe(400)
    expect((await s.check(token, { network: 'bsc', token: 'USDT', payer: '0x123' })).status).toBe(400)
    expect((await (await s.check(token, { network: 'polygon', token: 'USDT', payer: account.address })).json()).error.code).toBe('offer_not_available')
    await s.w.call('DELETE', `/v1/mandates/${id}`)
    const gone = await s.check(token, { network: 'bsc', token: 'USDT', payer: account.address })
    expect(gone.status).toBe(409)
  })

  test('too many requests for one link are refused', async () => {
    const s = await setup({ limits: { perLinkPerMinute: 2 } })
    const { token } = await s.link()
    expect((await s.page(token)).status).toBe(200)
    expect((await s.page(token)).status).toBe(200)
    expect((await s.page(token)).status).toBe(429)
  })
})

describe('the page terms are what the backend binds', () => {
  test('sign with the offered terms: active; the page then shows the subscription, not the address', async () => {
    const s = await setup()
    const { id, token } = await s.link()
    const [offer] = (await (await s.page(token)).json()).offers
    const p = await s.wallet(10n * ONE)
    const check = await (await s.check(token, { network: 'bsc', token: 'USDT', payer: p.account.address })).json()
    expect(check.ready).toBe(true)
    await p.send(d.f.token, d.tokenAbi, 'approve', [d.f.mandates, 2n ** 255n])
    const t = offer.sign.terms
    await p.send(d.f.mandates, d.mandatesAbi, 'createMandate', [t.token, BigInt(t.price), BigInt(t.capPerPeriod), t.period, t.maxCycles, t.expiry, t.checkoutRef as Hex])
    await s.w.worker()
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id } })).status).toBe('active')

    const body = await (await s.page(token)).json()
    expect(body.status).toBe('active')
    expect(body.offers).toEqual([])
    expect(body.subscription).toMatchObject({ network: 'bsc', token: 'USDT', charges_done: 0 })
    expect(body.subscription.payer).toBe(`${p.account.address.slice(0, 6)}…`)
    expect(JSON.stringify(body).toLowerCase()).not.toContain(p.account.address.slice(-6).toLowerCase())
  })
})

describe('POST /checkout/{token}/gas (BNB, ADR 0005)', () => {
  test('tokens but no gas: one top-up of the estimate x 1.5, then the payer signs themselves', async () => {
    const s = await setup()
    const { id, token } = await s.link()
    const p = await s.wallet(10n * ONE)
    await d.f.node.testClient.setBalance({ address: p.account.address, value: 0n })
    const before = await (await s.check(token, { network: 'bsc', token: 'USDT', payer: p.account.address })).json()
    expect(before).toMatchObject({ problems: ['insufficient_gas'], gas_grant: 'available' })

    expect((await s.gas(token, { network: 'bsc', token: 'USDT', payer: p.account.address })).status).toBe(202)
    expect((await (await s.gas(token, { network: 'bsc', token: 'USDT', payer: p.account.address })).json()).error.code).toBe('already_granted')
    for (let i = 0; i < 4; i++) await s.sponsor.tick()
    const row = await prisma.sponsoredTx.findFirstOrThrow({ where: { mandateId: id, kind: 'gas_grant' } })
    expect(row.status).toBe('mined')
    expect(await d.f.node.publicClient.getBalance({ address: p.account.address })).toBe(BigInt(row.valueWei!.toFixed(0)))
    expect(BigInt(row.valueWei!.toFixed(0))).toBe((BigInt(before.native.needed_wei) * 10_000n) / 15_000n * 15_000n / 10_000n)

    const after = await (await s.check(token, { network: 'bsc', token: 'USDT', payer: p.account.address })).json()
    expect(after.ready).toBe(true)
    const [offer] = (await (await s.page(token)).json()).offers
    const t = offer.sign.terms
    await p.send(d.f.token, d.tokenAbi, 'approve', [d.f.mandates, 2n ** 255n])
    await p.send(d.f.mandates, d.mandatesAbi, 'createMandate', [t.token, BigInt(t.price), BigInt(t.capPerPeriod), t.period, t.maxCycles, t.expiry, t.checkoutRef as Hex])
    await s.w.worker()
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id } })).status).toBe('active')
  })

  test('no top-up for an empty wallet, a wallet that has gas, a costly moment or a sponsored network', async () => {
    const s = await setup()
    const { token } = await s.link()
    const empty = await s.wallet()
    await d.f.node.testClient.setBalance({ address: empty.account.address, value: 0n })
    const code = async (who: string, sx = s, tk = token) => (await (await sx.gas(tk, { network: 'bsc', token: 'USDT', payer: who })).json()).error?.code
    expect(await code(empty.account.address)).toBe('insufficient_balance')
    const rich = await s.wallet(10n * ONE)
    expect(await code(rich.account.address)).toBe('gas_not_needed')

    const costly = await setup({ maxGrantWei: 1n })
    const c = await costly.link()
    const poor = await costly.wallet(10n * ONE)
    await d.f.node.testClient.setBalance({ address: poor.account.address, value: 0n })
    expect(await code(poor.account.address, costly, c.token)).toBe('gas_too_expensive')

    const sponsored = await setup({ gas: 'sponsored' })
    const sp = await sponsored.link()
    expect(await code(poor.account.address, sponsored, sp.token)).toBe('not_needed_here')
    expect(await prisma.sponsoredTx.count({ where: { mandate: { checkoutToken: { in: [token, c.token, sp.token] } } } })).toBe(0)
  })
})

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { Address, Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import { createApp } from '../app'
import { ONE } from '../chains/evm/anvil-fixture'
import type { EvmNetwork } from '../chains/networks'
import { createPrisma } from '../db'
import { deployWorld } from '../keeper/anvil-world'
import { createCheckoutChain } from './chain'
import { euEeaCountries } from './routes'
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

async function setup(opts: { gas?: EvmNetwork['checkoutGas']; limits?: { perIpPerMinute?: number; perLinkPerMinute?: number }; maxGrantWei?: bigint; geo?: boolean } = {}) {
  const w = await d.world()
  const network = { ...w.network, checkoutGas: opts.gas ?? w.network.checkoutGas, sponsorLimits: { ...w.network.sponsorLimits, maxGrantWei: opts.maxGrantWei ?? 10n ** 17n } }
  const geo = opts.geo ? { header: 'cf-ipcountry', blocked: euEeaCountries } : undefined
  const app = createApp({ prisma, checkout: { prisma, networks: [network], chains: new Map([[network.id, createCheckoutChain(network)]]), limits: opts.limits, geo } })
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

describe('cancel by link (checkout §6, ADR 0005 decision 2)', () => {
  /** A live subscription signed by a fresh wallet through the page's own terms. */
  async function subscribed(s: Awaited<ReturnType<typeof setup>>) {
    const { id, token } = await s.link()
    const [offer] = (await (await s.page(token)).json()).offers
    const p = await s.wallet(10n * ONE)
    const t = offer.sign.terms
    await p.send(d.f.token, d.tokenAbi, 'approve', [d.f.mandates, 2n ** 255n])
    await p.send(d.f.mandates, d.mandatesAbi, 'createMandate', [t.token, BigInt(t.price), BigInt(t.capPerPeriod), t.period, t.maxCycles, t.expiry, t.checkoutRef as Hex])
    await s.w.worker()
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id } })).status).toBe('active')
    return { id, token, account: p.account }
  }
  const post = (s: Awaited<ReturnType<typeof setup>>, path: string, body?: unknown) =>
    s.app.request(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  const challenge = async (s: Awaited<ReturnType<typeof setup>>, token: string) => (await post(s, `/checkout/${token}/cancel/challenge`)).json()
  const sign = (account: { signTypedData: (a: never) => Promise<Hex> }, c: any) =>
    account.signTypedData({ domain: c.domain, types: c.types, primaryType: c.primaryType, message: { ...c.message, expires: BigInt(c.message.expires) } } as never)

  test('the wallet signs a one-time message: cancelled by the payer, the merchant hears once', async () => {
    const s = await setup()
    const sub = await subscribed(s)
    const c = await challenge(s, sub.token)
    expect(c.message).toMatchObject({ action: 'Cancel subscription', subscription: sub.id, plan: 'VPN' })
    expect(c.domain).toEqual({ name: 'Loply', version: '1', chainId: s.network.chainId })
    const res = await post(s, `/checkout/${sub.token}/cancel`, { nonce: c.message.nonce, signature: await sign(sub.account, c) })
    expect(res.status).toBe(200)
    expect(await prisma.mandate.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({ status: 'cancelled', cancelledBy: 'payer', nextChargeAt: null })
    const events = await prisma.webhookEvent.findMany({ where: { type: 'mandate.cancelled', dedupKey: `mandate.cancelled:${sub.id}` } })
    expect(events).toHaveLength(1)
    expect(JSON.parse(events[0]!.body).data.cancelled_by).toBe('payer')
    expect((await (await s.page(sub.token)).json()).subscription).toMatchObject({ cancelled_by: 'payer' })
  })

  test('a stranger signature, a used, expired or foreign message cancel nothing', async () => {
    const s = await setup()
    const sub = await subscribed(s)
    const other = await subscribed(s)
    const stranger = privateKeyToAccount(generatePrivateKey())
    const code = async (body: unknown) => (await (await post(s, `/checkout/${sub.token}/cancel`, body)).json()).error?.code
    const c = await challenge(s, sub.token)
    expect(await code({ nonce: c.message.nonce, signature: await sign(stranger, c) })).toBe('bad_signature')
    const foreign = await challenge(s, other.token)
    expect(await code({ nonce: foreign.message.nonce, signature: await sign(sub.account, foreign) })).toBe('bad_challenge')
    expect(await code({ nonce: `0x${'ab'.repeat(32)}`, signature: await sign(sub.account, c) })).toBe('bad_challenge')
    const old = await challenge(s, sub.token)
    await prisma.$executeRaw`ALTER TABLE cancel_challenge DISABLE TRIGGER cancel_challenge_once`
    try {
      await prisma.cancelChallenge.update({ where: { id: old.message.nonce }, data: { expiresAt: new Date(Date.now() - 1000) } })
    } finally {
      await prisma.$executeRaw`ALTER TABLE cancel_challenge ENABLE TRIGGER cancel_challenge_once`
    }
    expect(await code({ nonce: old.message.nonce, signature: await sign(sub.account, old) })).toBe('bad_challenge')
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('active')
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: other.id } })).status).toBe('active')
  })

  test('the address suffix works, case aside; five misses lock it for good, the signature still works', async () => {
    const s = await setup()
    const sub = await subscribed(s)
    const suffix = sub.account.address.slice(-6)
    const wrong = suffix === '000000' ? '111111' : '000000'
    const code = async (body: unknown) => (await (await post(s, `/checkout/${sub.token}/cancel`, body)).json()).error?.code
    for (let i = 0; i < 4; i++) expect(await code({ address_suffix: wrong })).toBe('wrong_suffix')
    expect(await code({ address_suffix: wrong })).toBe('suffix_locked')
    expect(await code({ address_suffix: suffix })).toBe('suffix_locked')
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('active')
    const c = await challenge(s, sub.token)
    expect((await post(s, `/checkout/${sub.token}/cancel`, { nonce: c.message.nonce, signature: await sign(sub.account, c) })).status).toBe(200)

    const second = await subscribed(s)
    expect((await post(s, `/checkout/${second.token}/cancel`, { address_suffix: second.account.address.slice(-6).toUpperCase() })).status).toBe(200)
    expect(await prisma.mandate.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({ status: 'cancelled', cancelledBy: 'payer' })
  })

  test('nothing to cancel on a link nobody signed; attempts are history', async () => {
    const s = await setup()
    const { id, token } = await s.link()
    expect((await (await post(s, `/checkout/${token}/cancel/challenge`)).json()).error.code).toBe('not_cancellable')
    expect((await (await post(s, `/checkout/${token}/cancel`, { address_suffix: 'abcdef' })).json()).error.code).toBe('not_cancellable')
    const sub = await subscribed(s)
    await post(s, `/checkout/${sub.token}/cancel`, { address_suffix: 'zzzzzz' })
    await post(s, `/checkout/${sub.token}/cancel`, { address_suffix: sub.account.address.slice(-6) === '000000' ? '111111' : '000000' })
    await expect(Promise.resolve(prisma.cancelAttempt.deleteMany({ where: { mandateId: sub.id } }))).rejects.toThrow()
    expect(id).toBeTruthy()
  })
})

describe('region cut-off (CLAUDE.md §7)', () => {
  test('from the EU/EEA the page says so and signing up is refused; elsewhere and without the header it works', async () => {
    const s = await setup({ geo: true })
    const { token } = await s.link()
    const { account } = await s.wallet(10n * ONE)
    const body = { network: 'bsc', token: 'USDT', payer: account.address }
    const from = (country?: string): Record<string, string> => (country ? { 'cf-ipcountry': country } : {})
    const page = async (country?: string) => (await s.app.request(`/checkout/${token}`, { headers: from(country) })).json()
    const check = (country?: string) => s.app.request(`/checkout/${token}/check`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...from(country) } })
    expect((await page('DE')).region_blocked).toBe(true)
    expect((await check('DE')).status).toBe(451)
    expect((await check('no')).status).toBe(451)
    for (const action of ['sponsor', 'gas']) {
      expect((await s.app.request(`/checkout/${token}/${action}`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', 'cf-ipcountry': 'FR' } })).status).toBe(451)
    }
    expect((await page('TR')).region_blocked).toBe(false)
    expect((await check('TR')).status).toBe(200)
    expect((await check()).status).toBe(200)
  })
})

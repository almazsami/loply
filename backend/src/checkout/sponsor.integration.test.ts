import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'

import { createApp } from '../app'
import { mandateAuthorizationTypes } from '../chains/evm/abi'
import { artifact } from '../chains/evm/anvil-harness'
import { ONE } from '../chains/evm/anvil-fixture'
import { validateNetwork, type EvmNetwork } from '../chains/networks'
import { createPrisma } from '../db'
import { deployWorld } from '../keeper/anvil-world'
import { createCheckoutChain } from './chain'
import { createSponsor } from './sponsor'
import { createSponsorWriter, type SponsorWriter } from './sponsor-writer'

// Sponsored checkout (ADR 0005) on the real contract with a permit token shaped like USDT0 (salt
// domain): the payer holds no native coin, signs twice, and we send. Every refusal must cost no gas.
const prisma = createPrisma(Bun.env.DATABASE_URL!)
let d: Awaited<ReturnType<typeof deployWorld>>
let testUsd: Address
let tokenAbi: Awaited<ReturnType<typeof artifact>>['abi']
const permitName = 'Loply Test USD (worthless)'

beforeAll(async () => {
  d = await deployWorld(prisma, 'sponsor-test')
  const t = await artifact('TestUSD.sol', 'TestUSD')
  tokenAbi = t.abi
  testUsd = await d.f.node.deploy(t.abi, t.bytecode, [])
  await d.f.node.send(d.f.onMandates('admin', 'setTokenAllowed', [testUsd, true]))
  // Plans freeze the token of the network at creation: point the network at the permit token first.
  d.f.network = validateNetwork({
    ...d.f.network,
    checkoutGas: 'sponsored',
    tokens: { USDT: { address: testUsd, decimals: 6, permit: { name: permitName, version: '1', domain: 'salt' } } },
  })
})
afterAll(async () => {
  d?.f.stop()
  await prisma.$disconnect()
})

async function setup(opts: { limits?: EvmNetwork['sponsorLimits']; writer?: (w: SponsorWriter) => SponsorWriter } = {}) {
  const w = await d.world()
  const network = { ...w.network, sponsorLimits: opts.limits ?? w.network.sponsorLimits }
  const app = createApp({ prisma, checkout: { prisma, networks: [network], chains: new Map([[network.id, createCheckoutChain(network)]]) } })
  const sponsorKey = generatePrivateKey()
  const sponsorAddress = privateKeyToAccount(sponsorKey).address
  await d.f.node.testClient.setBalance({ address: sponsorAddress, value: 10n ** 18n })
  const base = createSponsorWriter(network, sponsorKey)
  const sponsor = createSponsor({ prisma, network, writer: opts.writer ? opts.writer(base) : base, log: () => {} })
  const link = async () => {
    const md = await w.call('POST', '/v1/mandates', { plan_id: w.plan.plan_id, customer_ref: 'tg_sponsor' })
    return { id: md.mandate_id as string, token: (md.sign_url as string).replace('https://pay.test/m/', '') }
  }
  const page = async (token: string) => (await app.request(`/checkout/${token}`)).json()
  const post = (token: string, body: unknown) => app.request(`/checkout/${token}/sponsor`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  const sponsorNonce = () => d.f.node.publicClient.getTransactionCount({ address: sponsorAddress })
  /** Ticks until the sponsor has nothing in flight; anvil mines each transaction at once. */
  const run = async () => {
    let last
    for (let i = 0; i < 6; i++) last = await sponsor.tick()
    return last
  }
  return { w, network, app, link, page, post, sponsor, run, sponsorNonce }
}

/** A payer with tokens and no native coin at all. */
async function payer(tokens = 10n * ONE) {
  const account = privateKeyToAccount(generatePrivateKey())
  await d.f.node.send(d.f.node.wallet(d.f.accounts.admin).writeContract({ address: testUsd, abi: tokenAbi, functionName: 'mint', args: [account.address, tokens] }))
  return account
}

const now = () => Math.floor(Date.now() / 1000)

/** What the page would have the wallet sign: the mandate and, optionally, the permit. */
async function signed(account: PrivateKeyAccount, offer: any, o: { nonce?: bigint; deadline?: number; permit?: boolean; permitValue?: bigint; price?: string; signer?: PrivateKeyAccount } = {}) {
  const t = offer.sign.terms
  const deadline = o.deadline ?? now() + 20 * 60
  const nonce = o.nonce ?? 0n
  const signature = await (o.signer ?? account).signTypedData({
    domain: offer.sign.domain,
    types: mandateAuthorizationTypes,
    primaryType: 'MandateAuthorization',
    message: {
      payer: account.address,
      token: t.token,
      price: BigInt(o.price ?? t.price),
      capPerPeriod: BigInt(t.capPerPeriod),
      period: t.period,
      maxCycles: t.maxCycles,
      expiry: t.expiry,
      checkoutRef: t.checkoutRef,
      nonce,
      deadline: BigInt(deadline),
    },
  })
  let permit = null
  if (o.permit !== false) {
    const value = o.permitValue ?? 2n ** 255n
    const sig = await account.signTypedData({
      domain: { name: offer.sign.permit.name, version: offer.sign.permit.version, verifyingContract: offer.sign.permit.verifyingContract, salt: offer.sign.permit.salt },
      types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
      primaryType: 'Permit',
      message: { owner: account.address, spender: offer.contract, value, nonce: 0n, deadline: BigInt(deadline) },
    })
    permit = { value: value.toString(), deadline, v: Number(BigInt(`0x${sig.slice(130, 132)}`)), r: sig.slice(0, 66) as Hex, s: `0x${sig.slice(66, 130)}` as Hex }
  }
  return { network: 'bsc', token: 'USDT', payer: account.address, expiry: t.expiry, nonce: nonce.toString(), deadline, signature, permit }
}

describe('sponsored checkout', () => {
  test('a payer with no native coin signs; we send; the subscription is theirs and they paid no gas', async () => {
    const s = await setup()
    const { id, token } = await s.link()
    const [offer] = (await s.page(token)).offers
    expect(offer.gas).toBe('sponsored')
    expect(offer.sign.permit).toEqual({ name: permitName, version: '1', verifyingContract: testUsd, salt: `0x${(97).toString(16).padStart(64, '0')}` })
    const p = await payer()
    const res = await s.post(token, await signed(p, offer))
    expect(res.status).toBe(202)
    expect((await s.page(token)).sponsored).toMatchObject({ kind: 'sponsor_mandate', status: 'requested' })

    await s.run()
    const row = await prisma.sponsoredTx.findFirstOrThrow({ where: { mandateId: id } })
    expect(row.status).toBe('mined')
    expect(await prisma.gasSpend.findUnique({ where: { txHash: row.txHash! } })).toMatchObject({ purpose: 'sponsor_mandate' })
    await s.w.worker()
    const m = await prisma.mandate.findUniqueOrThrow({ where: { id } })
    expect(m.status).toBe('active')
    expect(m.payerAddress?.toLowerCase()).toBe(p.address.toLowerCase())
    expect(await d.f.node.publicClient.getBalance({ address: p.address })).toBe(0n)
    expect((await s.page(token)).sponsored).toMatchObject({ status: 'mined', tx_hash: row.txHash })
  })

  test('the API refuses for free: wrong signer, other terms, stale nonce, no balance, no allowance, long deadline', async () => {
    const s = await setup()
    const { token } = await s.link()
    const [offer] = (await s.page(token)).offers
    const p = await payer()
    const code = async (body: unknown) => (await (await s.post(token, body)).json()).error?.code
    const before = await s.sponsorNonce()
    expect(await code(await signed(p, offer, { signer: privateKeyToAccount(generatePrivateKey()) }))).toBe('bad_signature')
    expect(await code(await signed(p, offer, { price: '1' }))).toBe('bad_signature')
    expect(await code(await signed(p, offer, { nonce: 5n }))).toBe('stale_nonce')
    expect(await code(await signed(await payer(ONE), offer))).toBe('insufficient_balance')
    expect(await code(await signed(p, offer, { permit: false }))).toBe('allowance_required')
    expect(await code(await signed(p, offer, { permitValue: ONE }))).toBe('permit_too_small')
    expect(await code(await signed(p, offer, { deadline: now() + 31 * 60 }))).toBe('bad_deadline')
    expect(await code({ ...(await signed(p, offer)), expiry: offer.sign.terms.expiry + 60 * 86_400 })).toBe('bad_expiry')
    expect((await s.post(token, { network: 'bsc' })).status).toBe(400)
    expect(await prisma.sponsoredTx.count({ where: { mandateId: (await prisma.mandate.findFirstOrThrow({ where: { checkoutToken: token } })).id } })).toBe(0)
    expect(await s.sponsorNonce()).toBe(before)
  })

  test('one request at a time; three refused dry runs end sponsoring for the link, at no gas', async () => {
    const s = await setup()
    const { id, token } = await s.link()
    const [offer] = (await s.page(token)).offers
    const p = await payer()
    const before = await s.sponsorNonce()
    // A permit nobody signed and no allowance: the API cannot tell, the free dry run can.
    const broken = async () => ({ ...(await signed(p, offer)), permit: { value: (2n ** 255n).toString(), deadline: now() + 600, v: 27, r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}` } })
    for (let i = 1; i <= 3; i++) {
      expect((await s.post(token, await broken())).status).toBe(202)
      if (i === 1) expect((await (await s.post(token, await broken())).json()).error.code).toBe('in_progress')
      await s.run()
      expect((await prisma.sponsoredTx.findFirstOrThrow({ where: { mandateId: id, attempt: i } })).reason).toBe('InsufficientAllowance')
    }
    expect((await (await s.post(token, await signed(p, offer))).json()).error.code).toBe('too_many_attempts')
    expect(await s.sponsorNonce()).toBe(before)
  })

  test('the daily ceilings hold: per merchant, and for the whole network', async () => {
    const counted = { network: d.f.network.id, kind: 'sponsor_mandate', status: { not: 'rejected' } }
    const perMerchant = await setup({ limits: { perMerchantPerDay: 1, perDay: 1_000, maxGrantWei: 0n } })
    const a = await perMerchant.link()
    const b = await perMerchant.link()
    expect((await perMerchant.post(a.token, await signed(await payer(), (await perMerchant.page(a.token)).offers[0]))).status).toBe(202)
    expect((await (await perMerchant.post(b.token, await signed(await payer(), (await perMerchant.page(b.token)).offers[0]))).json()).error.code).toBe('daily_limit')
    await perMerchant.run()

    // Another merchant, but the network has had its fill today.
    const today = await prisma.sponsoredTx.count({ where: counted })
    const network = await setup({ limits: { perMerchantPerDay: 100, perDay: today, maxGrantWei: 0n } })
    const c = await network.link()
    expect((await (await network.post(c.token, await signed(await payer(), (await network.page(c.token)).offers[0]))).json()).error.code).toBe('daily_limit')
  })

  test('a crash between signing and sending: the stored bytes go out, one mandate', async () => {
    let fail = true
    const s = await setup({
      writer: (w) => ({
        ...w,
        async broadcast(raw) {
          if (fail) {
            fail = false
            throw new Error('process died')
          }
          return w.broadcast(raw)
        },
      }),
    })
    const { id, token } = await s.link()
    const [offer] = (await s.page(token)).offers
    const countBefore = await d.f.node.publicClient.readContract({ address: d.f.mandates, abi: d.mandatesAbi, functionName: 'mandateCount' })
    expect((await s.post(token, await signed(await payer(), offer))).status).toBe(202)
    await expect(s.sponsor.tick()).rejects.toThrow('process died')
    const signedRow = await prisma.sponsoredTx.findFirstOrThrow({ where: { mandateId: id } })
    expect(signedRow.status).toBe('signed')
    await s.run()
    const row = await prisma.sponsoredTx.findFirstOrThrow({ where: { mandateId: id } })
    expect([row.status, row.txHash]).toEqual(['mined', signedRow.txHash])
    const countAfter = await d.f.node.publicClient.readContract({ address: d.f.mandates, abi: d.mandatesAbi, functionName: 'mandateCount' })
    expect(countAfter).toBe((countBefore as bigint) + 1n)
  })

  test('the database keeps a request as it was and a signed transaction as it was signed', async () => {
    const s = await setup()
    const { id, token } = await s.link()
    const [offer] = (await s.page(token)).offers
    await s.post(token, await signed(await payer(), offer))
    const row = await prisma.sponsoredTx.findFirstOrThrow({ where: { mandateId: id } })
    await expect(Promise.resolve(prisma.sponsoredTx.update({ where: { id: row.id }, data: { payer: '0x0' } }))).rejects.toThrow()
    await expect(Promise.resolve(prisma.sponsoredTx.create({ data: { mandateId: id, merchantId: row.merchantId, network: row.network, kind: 'sponsor_mandate', attempt: 2, payer: row.payer, request: {}, status: 'requested' } }))).rejects.toThrow()
    await expect(Promise.resolve(prisma.sponsoredTx.create({ data: { mandateId: id, merchantId: row.merchantId, network: row.network, kind: 'sponsor_mandate', attempt: 4, payer: row.payer, request: {}, status: 'rejected' } }))).rejects.toThrow()
    await s.run()
    const mined = await prisma.sponsoredTx.findFirstOrThrow({ where: { id: row.id } })
    await expect(Promise.resolve(prisma.sponsoredTx.update({ where: { id: row.id }, data: { rawTx: '0x00' } }))).rejects.toThrow()
    await expect(Promise.resolve(prisma.sponsoredTx.update({ where: { id: row.id }, data: { status: 'requested' } }))).rejects.toThrow()
    expect(mined.status).toBe('mined')
  })
})

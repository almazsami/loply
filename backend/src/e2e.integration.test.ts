import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { getAddress } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import { signedRequest } from './api/test-client'
import { ONE } from './chains/evm/anvil-fixture'
import { createPrisma } from './db'
import { deployWorld, payoutAccount, payoutKey } from './keeper/anvil-world'
import { createPayoutSender } from './payouts/sender'

// AGENTS.md §1, the MVP definition, on anvil: merchant registered → plan → customer signs the
// mandate → three automatic charges → merchant balance → AML → payout to the merchant's address →
// a signed webhook at every step, received over HTTP and verified the way the merchant would.
const prisma = createPrisma(Bun.env.DATABASE_URL!)
let d: Awaited<ReturnType<typeof deployWorld>>
const received: { event: string; verified: boolean; id: string }[] = []
let secret = ''
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(req) {
    const body = await req.text()
    const [t, v1] = (req.headers.get('x-loply-signature') ?? '').split(',').map((p) => p.split('=')[1] ?? '')
    const expected = createHmac('sha256', secret).update(`${t}.${body}`).digest()
    const verified = v1!.length === 64 && timingSafeEqual(expected, Buffer.from(v1!, 'hex')) && Math.abs(Date.now() / 1000 - Number(t)) < 300
    const parsed = JSON.parse(body)
    received.push({ event: parsed.event, verified, id: parsed.event_id })
    return new Response(null, { status: 204 })
  },
})
beforeAll(async () => {
  d = await deployWorld(prisma, `e2e-${randomUUID().slice(0, 6)}`)
})
afterAll(async () => {
  server.stop(true)
  d?.f.stop()
  await prisma.$disconnect()
})

test('AGENTS.md §1 end to end: three charges, AML, payout, a verified webhook at every step', async () => {
  const w = await d.world({ maxCharges: 3 })
  await prisma.merchant.update({ where: { id: w.merchant.merchantId }, data: { webhookUrl: `http://127.0.0.1:${server.port}/hook` } })
  secret = w.merchant.webhookSecret
  const deliver = () => w.deliverWebhooks()

  const md = await w.subscribe()
  await deliver()
  expect(received.map((r) => r.event)).toEqual(['mandate.activated'])

  for (let cycle = 0; cycle < 3; cycle++) {
    if (cycle > 0) {
      const due = (await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })).nextChargeAt!
      await d.warp(Math.ceil((due.getTime() - (await d.chainNow()).getTime()) / 1000) + 60)
    }
    await w.keep()
    await w.worker()
    await deliver()
  }
  expect(await w.available()).toBe(12n * ONE)
  expect((await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })).status).toBe('exhausted')

  // Payout of everything to the merchant's own address.
  const sweep = await w.ledger.planSweep(w.network.id, 'USDT')
  await d.f.node.send(d.f.treasuryTransfer(payoutAccount.address, BigInt(sweep!.amount.toFixed(0))))
  await w.worker()
  const to = getAddress(privateKeyToAccount(generatePrivateKey()).address)
  const p = await (
    await signedRequest(w.app, { merchantId: w.merchant.merchantId, secret: w.merchant.apiSecret, method: 'POST', path: '/v1/payouts', body: { network: 'bsc', token: 'USDT', amount: '12.00', address: to }, idempotencyKey: randomUUID() })
  ).json()
  await createPayoutSender({ prisma, network: w.network, privateKey: payoutKey() }).send(p.payout_id)
  await w.worker()
  await deliver()

  // mandate.expiring after the second charge: one left of three, fewer than two (webhooks-spec §3).
  expect(received.map((r) => r.event)).toEqual([
    'mandate.activated',
    'charge.completed',
    'charge.completed',
    'mandate.expiring',
    'charge.completed',
    'mandate.exhausted',
    'payout.completed',
  ])
  expect(received.every((r) => r.verified)).toBe(true)
  expect(new Set(received.map((r) => r.id)).size).toBe(received.length)
  expect((await w.call('GET', '/v1/balances')).balances[0]).toMatchObject({ available: '0.00', pending_aml: '0.00', on_hold: '0.00', payout_pending: '0.00' })
})

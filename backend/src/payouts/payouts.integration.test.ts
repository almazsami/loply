import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { getAddress, type Address } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import { signedRequest } from '../api/test-client'
import { ONE } from '../chains/evm/anvil-fixture'
import { createPrisma } from '../db'
import { deployWorld, payoutAccount, payoutKey } from '../keeper/anvil-world'
import { accounts, assetOf } from '../ledger/accounts'
import { reconcile } from '../ledger/reconcile'
import { createPayoutSender, PayoutError } from './sender'

// Balances and payouts end to end on anvil: charge → AML → sweep → payout request → operator sends
// → final transfer → booked (api-spec §3.4, ledger-and-aml-spec §3.2).
const prisma = createPrisma(Bun.env.DATABASE_URL!)
let d: Awaited<ReturnType<typeof deployWorld>>
beforeAll(async () => {
  d = await deployWorld(prisma, `po-${randomUUID().slice(0, 6)}`)
})
afterAll(async () => {
  d?.f.stop()
  await prisma.$disconnect()
})

const balanceOf = async (who: Address) =>
  (await d.f.node.publicClient.readContract({
    address: d.f.token,
    abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }],
    functionName: 'balanceOf',
    args: [who],
  })) as bigint

/** A merchant with 4.00 available after one real charge, and the money swept to the payout address. */
async function funded() {
  const w = await d.world()
  await w.subscribe()
  await w.keep()
  await w.worker()
  expect(await w.available()).toBe(4n * ONE)
  const sweep = await w.ledger.planSweep(w.network.id, 'USDT')
  expect(sweep).not.toBeNull()
  await d.f.node.send(d.f.treasuryTransfer(payoutAccount.address, BigInt(sweep!.amount.toFixed(0))))
  await w.worker()
  const post = (body: unknown, key: string = randomUUID()) =>
    signedRequest(w.app, { merchantId: w.merchant.merchantId, secret: w.merchant.apiSecret, method: 'POST', path: '/v1/payouts', body, idempotencyKey: key })
  const sender = createPayoutSender({ prisma, network: w.network, privateKey: payoutKey() })
  const to = getAddress(privateKeyToAccount(generatePrivateKey()).address)
  return { w, post, sender, to }
}

describe('payouts', () => {
  test('request reserves, the operator sends, the final transfer books it; balances and chain agree', async () => {
    const { w, post, sender, to } = await funded()
    const key = randomUUID()
    const res = await post({ network: 'bsc', token: 'USDT', amount: '3.00', address: to }, key)
    expect(res.status).toBe(201)
    const p = await res.json()
    expect(p).toMatchObject({ status: 'requested', network: 'bsc', token: 'USDT', amount: '3.00', address: to.toLowerCase() })
    // Same key: the same payout, nothing reserved twice; same key, other terms: 409.
    expect((await (await post({ network: 'bsc', token: 'USDT', amount: '3.00', address: to }, key)).json()).payout_id).toBe(p.payout_id)
    expect((await post({ network: 'bsc', token: 'USDT', amount: '2.00', address: to }, key)).status).toBe(409)
    const balances = await w.call('GET', '/v1/balances')
    expect(balances.balances).toEqual([{ network: 'bsc', token: 'USDT', available: '1.00', pending_aml: '0.00', on_hold: '0.00', payout_pending: '3.00' }])

    const sent = await sender.send(p.payout_id)
    expect(sent.status).toBe('sent')
    expect(await balanceOf(to)).toBe(3n * ONE)
    // A repeat of the command sends nothing new.
    await sender.send(p.payout_id)
    expect(await balanceOf(to)).toBe(3n * ONE)
    await w.worker()
    expect(await w.call('GET', `/v1/payouts/${p.payout_id}`)).toMatchObject({ status: 'completed', tx_hash: sent.txHash })
    expect((await w.events()).filter((e) => e.startsWith('payout.'))).toEqual(['payout.completed'])
    expect((await w.call('GET', '/v1/balances')).balances[0]).toMatchObject({ available: '1.00', payout_pending: '0.00' })
    const asset = assetOf(w.network, d.f.token)
    expect(await w.ledger.balance(accounts.payout(asset).code)).toBe(1n * ONE)
    expect(await prisma.gasSpend.count({ where: { txHash: sent.txHash!, purpose: 'payout' } })).toBe(1)
    // The ledger and the chain agree (spec §8).
    const report = await reconcile({ prisma, networks: [w.network], log: () => {} })
    expect(report.networks[0]).toMatchObject({ status: 'ok' })
  })

  test('more than available: refused, nothing reserved; a refused key stays refused', async () => {
    const { w, post, to } = await funded()
    const key = randomUUID()
    const res = await post({ network: 'bsc', token: 'USDT', amount: '4.01', address: to }, key)
    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ error: { code: 'insufficient_funds', details: { required: '4.01', available: '4.00' } } })
    expect((await post({ network: 'bsc', token: 'USDT', amount: '4.01', address: to }, key)).status).toBe(422)
    expect(await w.available()).toBe(4n * ONE)
  })

  test('two identical requests at once, more than half the balance: one payout, reserved once, never stuck', async () => {
    const { w, post, to } = await funded()
    const key = randomUUID()
    const body = { network: 'bsc', token: 'USDT', amount: '3.00', address: to }
    const answers = await Promise.all(Array.from({ length: 6 }, () => post(body, key)))
    expect(answers.map((r) => r.status)).toEqual(Array(6).fill(201))
    const ids = new Set(await Promise.all(answers.map(async (r) => (await r.json()).payout_id)))
    expect(ids.size).toBe(1)
    expect(await prisma.payout.findUniqueOrThrow({ where: { id: [...ids][0] } })).toMatchObject({ status: 'requested' })
    expect((await w.call('GET', '/v1/balances')).balances[0]).toMatchObject({ available: '1.00', payout_pending: '3.00' })
  })

  test('bad requests: our own addresses, a bad amount, an unknown network', async () => {
    const { post, to } = await funded()
    const cases: [unknown, number][] = [
      [{ network: 'bsc', token: 'USDT', amount: '1.00', address: d.f.accounts.treasury.address }, 422],
      [{ network: 'bsc', token: 'USDT', amount: '1.00', address: payoutAccount.address }, 422],
      [{ network: 'bsc', token: 'USDT', amount: '1.00', address: d.f.mandates }, 422],
      [{ network: 'bsc', token: 'USDT', amount: '1.0000001', address: to }, 400],
      [{ network: 'bsc', token: 'USDT', amount: '0', address: to }, 400],
      [{ network: 'bsc', token: 'USDT', amount: '-1', address: to }, 400],
      [{ network: 'bsc', token: 'USDT', amount: '1.00', address: '0x1234' }, 400],
      [{ network: 'bsc', token: 'USDT', amount: '1.00', address: `0x${'0'.repeat(40)}` }, 400],
      [{ network: 'polygon', token: 'USDT', amount: '1.00', address: to }, 422],
    ]
    for (const [body, status] of cases) expect({ body, status: (await post(body)).status }).toEqual({ body, status })
  })

  test('the operator cancels a request: money back to available, payout.failed', async () => {
    const { w, post, sender, to } = await funded()
    const p = await (await post({ network: 'bsc', token: 'USDT', amount: '2.00', address: to })).json()
    expect((await sender.cancel(p.payout_id)).status).toBe('rejected')
    expect(await w.available()).toBe(4n * ONE)
    expect((await w.events()).at(-1)).toBe('payout.failed')
    // Repeating the command finishes nothing twice; sending a cancelled payout sends nothing.
    expect((await sender.cancel(p.payout_id)).status).toBe('rejected')
    expect(await w.available()).toBe(4n * ONE)
    await expect(sender.send(p.payout_id).then((x) => x.status)).resolves.toBe('rejected')
    expect(await balanceOf(to)).toBe(0n)
  })

  test('nothing is signed when the payout address holds too little', async () => {
    const { post, sender, to, w } = await funded()
    // Drain the payout address on chain first (this itself halts the network: unexplained outflow).
    const p = await (await post({ network: 'bsc', token: 'USDT', amount: '4.00', address: to })).json()
    const tx = await d.f.node.wallet(payoutAccount as never).writeContract({
      address: d.f.token,
      abi: [{ type: 'function', name: 'transfer', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] }],
      functionName: 'transfer',
      args: [to, await balanceOf(payoutAccount.address)],
    } as never)
    await d.f.node.publicClient.waitForTransactionReceipt({ hash: tx })
    await expect(sender.send(p.payout_id)).rejects.toThrow(PayoutError)
    expect((await prisma.payout.findUniqueOrThrow({ where: { id: p.payout_id } })).status).toBe('requested')
    // The worker sees money leave the payout address with no payout: the network halts.
    await w.worker()
    expect(await prisma.chainHalt.findUnique({ where: { network: w.network.id } })).toMatchObject({ reason: 'unexplained_outflow' })
    await expect(sender.send(p.payout_id)).rejects.toThrow('halted')
  })
})

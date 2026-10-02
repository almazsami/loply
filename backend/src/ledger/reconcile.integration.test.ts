import { afterAll, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'

import type { EvmNetwork } from '../chains/networks'
import { createPrisma } from '../db'
import { createLedger } from './ledger'
import { ChainBalanceUnavailable, reconcile, type BalanceReader } from './reconcile'

// Daily reconciliation, ledger-and-aml-spec §8. Chain balances come from a fake reader here; the
// real one is exercised against the testnets.
const prisma = createPrisma(Bun.env.DATABASE_URL!)
afterAll(() => prisma.$disconnect())

const USDT = '0x00000000000000000000000000000000000000aa'
const TREASURY = '0x00000000000000000000000000000000000000c1'
const PAYOUT = '0x00000000000000000000000000000000000000d1'
const STRANGER = '0x00000000000000000000000000000000000000e1'
let block = 1n

async function setup() {
  const id = `lr-${randomUUID().slice(0, 8)}`
  const net = { id, testnet: true, confirmQuorum: 1, rpcUrls: [], tokens: { USDT: { address: USDT, decimals: 6 } }, treasuries: [TREASURY], payouts: [PAYOUT] } as unknown as EvmNetwork
  const ledger = createLedger({ prisma, networks: [net], log: () => {} })
  const merchant = await prisma.merchant.create({ data: { name: 'test vpn' } })
  const chain = { [TREASURY]: 0n, [PAYOUT]: 0n } as Record<string, bigint>
  let readBlock = -1n
  const reader: BalanceReader = async (_n, _token, holder, at) => {
    readBlock = at
    return chain[holder]!
  }

  async function event(kind: string, amount: bigint, payload: Record<string, string>, extra: { mandateId?: string } = {}) {
    const tx = `0x${randomUUID().replaceAll('-', '')}`
    return prisma.chainEvent.create({
      data: { network: id, eventId: `${tx}:0`, blockHash: `0xb${block}`, blockNumber: block++, txHash: tx, kind, status: 'final', token: USDT, amount: amount.toString(), payload, ...extra },
    })
  }
  async function cursorAt(n: bigint) {
    await prisma.chainCursor.upsert({
      where: { network_kind: { network: id, kind: 'final' } },
      create: { network: id, kind: 'final', blockNumber: n, blockHash: '0xc' },
      update: { blockNumber: n },
    })
  }
  /** A 4.12 charge on chain and in the ledger, cleared by AML. */
  async function clearedCharge() {
    const chargeRef = `0x${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`
    await ledger.createChargeIntent({ network: id, chargeRef, mandateId: 1n, merchantId: merchant.id, token: USDT, amount: 4_120_000n, merchantCredit: 4_000_000n, commission: 20_000n, transactionFee: 100_000n, feeBearer: 'customer' })
    const e = await event('charged', 4_120_000n, { chargeRef, treasury: TREASURY }, { mandateId: '1' })
    chain[TREASURY]! += 4_120_000n
    await ledger.postFinalEvents(id)
    await ledger.amlDecision((await prisma.ledgerTransaction.findUniqueOrThrow({ where: { chainEventId: e.id } })).id, 'pass')
  }
  async function sweep() {
    const plan = await ledger.planSweep(id, 'USDT')
    const amount = BigInt(plan!.amount.toFixed(0))
    await event('treasury_outflow', amount, { from: TREASURY, to: PAYOUT })
    chain[TREASURY]! -= amount
    chain[PAYOUT]! += amount
    await ledger.postFinalEvents(id)
  }
  const run = (readBalance: BalanceReader = reader) => reconcile({ prisma, networks: [net], readBalance, log: () => {} })
  return { id, ledger, chain, event, cursorAt, clearedCharge, sweep, run, readAt: () => readBlock }
}

const mine = (r: Awaited<ReturnType<typeof reconcile>>, id: string) => r.networks.find((n) => n.network === id)!

test('a ledger that matches the chain reconciles, read at the final block the ledger reached', async () => {
  const s = await setup()
  await s.clearedCharge()
  await s.sweep()
  await s.cursorAt(block + 10n)
  const r = await s.run()
  const check = mine(r, s.id)
  expect(check.status).toBe('ok')
  expect(check.assets[0]!.chain).toEqual({ treasury: 120_000n, payout: 4_000_000n })
  expect(check.assets[0]!.problems).toEqual([])
  expect(s.readAt()).toBe(block + 10n)
})

test('events posted after the cursor block do not count against chain balances read at that block', async () => {
  const s = await setup()
  await s.clearedCharge()
  const at = block - 1n // the first charge's block
  await s.cursorAt(at)
  // A newer final charge, already in the ledger, but after the block the chain is read at.
  const before = s.chain[TREASURY]!
  await s.clearedCharge()
  const reader: BalanceReader = async (_n, _t, holder) => (holder === TREASURY ? before : 0n)
  const check = mine(await s.run(reader), s.id)
  expect(check.assets[0]!.problems).toEqual([])
  expect(check.status).toBe('ok')
  expect(check.assets[0]!.ledger.incoming).toBe(4_120_000n)
})

test('a treasury or payout balance that differs from the ledger is a mismatch with an incident', async () => {
  const s = await setup()
  await s.clearedCharge()
  await s.sweep()
  await s.cursorAt(block + 10n)
  s.chain[TREASURY]! += 1n
  s.chain[PAYOUT]! -= 1n
  const r = await s.run()
  expect(r.ok).toBe(false)
  expect(mine(r, s.id).status).toBe('mismatch')
  expect(mine(r, s.id).assets[0]!.problems.sort()).toEqual(['payout_differs', 'treasury_differs'])
  expect(await prisma.ledgerIncident.count({ where: { network: s.id, kind: 'reconciliation' } })).toBe(1)
})

test('merchants owed more than we hold is a mismatch even when every address matches', async () => {
  const s = await setup()
  await s.clearedCharge()
  // 4.12 stolen from the treasury: the ledger books it and halts; a person clears the halt.
  await s.event('treasury_outflow', 4_120_000n, { from: TREASURY, to: STRANGER })
  s.chain[TREASURY]! -= 4_120_000n
  await s.ledger.postFinalEvents(s.id)
  await prisma.chainHalt.delete({ where: { network: s.id } })
  await s.cursorAt(block + 10n)
  const check = mine(await s.run(), s.id)
  expect(check.status).toBe('mismatch')
  expect(check.assets[0]!.problems).toEqual(['owed_exceeds_holdings'])
})

test('a final event the ledger has not posted yet means "not settled", not a mismatch', async () => {
  const s = await setup()
  await s.clearedCharge()
  await s.event('treasury_inflow', 1n, {})
  s.chain[TREASURY]! += 1n
  await s.cursorAt(block + 10n)
  const r = await s.run()
  expect(mine(r, s.id).status).toBe('not_settled')
  expect(r.ok).toBe(false)
  expect(await prisma.ledgerIncident.count({ where: { network: s.id, kind: 'reconciliation' } })).toBe(0)
})

test('providers that fail or disagree mean "retry", not a mismatch', async () => {
  const s = await setup()
  await s.clearedCharge()
  await s.cursorAt(block + 10n)
  const r = await s.run(async () => {
    throw new ChainBalanceUnavailable('test')
  })
  expect(mine(r, s.id).status).toBe('chain_unavailable')
  expect(r.ok).toBe(false)
  expect(await prisma.ledgerIncident.count({ where: { network: s.id, kind: 'reconciliation' } })).toBe(0)
})

test('a halted network is reported as not reconciled', async () => {
  const s = await setup()
  await s.cursorAt(block)
  await prisma.chainHalt.create({ data: { network: s.id, reason: 'test', details: {} } })
  const r = await s.run()
  expect(r.ok).toBe(false)
  expect(mine(r, s.id).status).toBe('halted')
})

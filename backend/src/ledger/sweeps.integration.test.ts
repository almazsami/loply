import { afterAll, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'

import type { EvmNetwork } from '../chains/networks'
import { createPrisma } from '../db'
import { accounts } from './accounts'
import { createLedger, LedgerStateError } from './ledger'

// Treasury → payout sweeps and money leaving a treasury (ledger-and-aml-spec §3.2).
const prisma = createPrisma(Bun.env.DATABASE_URL!)
afterAll(() => prisma.$disconnect())

const USDT = '0x00000000000000000000000000000000000000aa'
const TREASURY = '0x00000000000000000000000000000000000000c1'
const PAYOUT = '0x00000000000000000000000000000000000000d1'
const STRANGER = '0x00000000000000000000000000000000000000e1'
let block = 1n

async function setup() {
  const id = `ls-${randomUUID().slice(0, 8)}`
  const net = { id, tokens: { USDT: { address: USDT, decimals: 6 } }, treasuries: [TREASURY], payouts: [PAYOUT] } as unknown as Pick<
    EvmNetwork,
    'id' | 'tokens' | 'treasuries' | 'payouts'
  >
  const ledger = createLedger({ prisma, networks: [net], log: () => {} })
  const merchant = await prisma.merchant.create({ data: { name: 'test vpn' } })
  const asset = `${id}:USDT`
  const balance = (a: { code: string }) => ledger.balance(a.code)

  async function chainEvent(kind: string, amount: bigint, payload: Record<string, string>, extra: { mandateId?: string } = {}) {
    const tx = `0x${randomUUID().replaceAll('-', '')}`
    return prisma.chainEvent.create({
      data: { network: id, eventId: `${tx}:0`, blockHash: `0xb${block}`, blockNumber: block++, txHash: tx, kind, status: 'final', token: USDT, amount: amount.toString(), payload, ...extra },
    })
  }

  /** A 4.12 charge credited to the merchant (4.00) and our revenue (0.12); returns its ledger id. */
  async function charge() {
    const chargeRef = `0x${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`
    await ledger.createChargeIntent({
      network: id,
      chargeRef,
      mandateId: 1n,
      merchantId: merchant.id,
      token: USDT,
      amount: 4_120_000n,
      merchantCredit: 4_000_000n,
      commission: 20_000n,
      transactionFee: 100_000n,
      feeBearer: 'customer',
    })
    const e = await chainEvent('charged', 4_120_000n, { chargeRef, treasury: TREASURY }, { mandateId: '1' })
    await ledger.postFinalEvents(id)
    return (await prisma.ledgerTransaction.findUniqueOrThrow({ where: { chainEventId: e.id } })).id
  }

  const outflow = (amount: bigint, to = PAYOUT) => chainEvent('treasury_outflow', amount, { from: TREASURY, to })

  return { id, ledger, merchant, asset, balance, charge, outflow }
}

test('a sweep moves only the merchants\' cleared money; a matching outflow books it once', async () => {
  const { id, ledger, merchant, asset, balance, charge, outflow } = await setup()
  await ledger.amlDecision(await charge(), 'pass')
  await charge() // still pending AML: stays on the treasury

  const plan = await ledger.planSweep(id, 'USDT')
  expect(plan!.amount.toFixed(0)).toBe('4000000')
  expect(plan!.toAddress).toBe(PAYOUT)
  await expect(ledger.planSweep(id, 'USDT')).rejects.toThrow(LedgerStateError)

  await outflow(4_000_000n)
  for (let i = 0; i < 5; i++) await ledger.postFinalEvents(id)
  expect(await balance(accounts.payout(asset))).toBe(4_000_000n)
  // Left on the treasury: our revenue from both charges and the pending charge.
  expect(await balance(accounts.incoming(asset))).toBe(4_240_000n)
  expect(await balance(accounts.available(merchant.id, asset))).toBe(4_000_000n)
  expect(await prisma.chainHalt.findUnique({ where: { network: id } })).toBeNull()
  // The payout address now covers what merchants are owed.
  expect(await ledger.planSweep(id, 'USDT')).toBeNull()
})

test('nothing is planned while no merchant money has cleared AML', async () => {
  const { id, ledger, charge } = await setup()
  await charge()
  expect(await ledger.planSweep(id, 'USDT')).toBeNull()
})

test('an outflow to our payout address in a different amount halts the network', async () => {
  const { id, ledger, asset, balance, charge, outflow } = await setup()
  await ledger.amlDecision(await charge(), 'pass')
  await ledger.planSweep(id, 'USDT')
  await outflow(3_000_000n)
  expect(await ledger.postFinalEvents(id)).toMatchObject({ halted: true, posted: 0, suspense: 1 })
  expect((await prisma.chainHalt.findUniqueOrThrow({ where: { network: id } })).reason).toBe('unexplained_outflow')
  // The money reached our own payout address: booked there, so reconciliation still matches the
  // chain; the alarm is about who signed it.
  expect(await balance(accounts.payout(asset))).toBe(3_000_000n)
  expect(await balance(accounts.unexplainedOutflow(asset))).toBe(0n)
  expect(await balance(accounts.incoming(asset))).toBe(1_120_000n)
  const incident = await prisma.ledgerIncident.findFirstOrThrow({ where: { network: id, kind: 'unexplained_outflow' } })
  expect((incident.details as { reason: string }).reason).toBe('no_matching_sweep')
})

test('an outflow anywhere but our payout address halts the network even if the amount matches a plan', async () => {
  const { id, ledger, charge, outflow } = await setup()
  await ledger.amlDecision(await charge(), 'pass')
  await ledger.planSweep(id, 'USDT')
  await outflow(4_000_000n, STRANGER)
  expect(await ledger.postFinalEvents(id)).toMatchObject({ halted: true, posted: 0 })
  const incident = await prisma.ledgerIncident.findFirstOrThrow({ where: { network: id, kind: 'unexplained_outflow' } })
  expect((incident.details as { reason: string }).reason).toBe('not_our_payout_address')
  expect(await ledger.balance(accounts.unexplainedOutflow(`${id}:USDT`).code)).toBe(4_000_000n)
  expect(await ledger.balance(accounts.payout(`${id}:USDT`).code)).toBe(0n)
})

test('a cancelled plan explains nothing', async () => {
  const { id, ledger, charge, outflow } = await setup()
  await ledger.amlDecision(await charge(), 'pass')
  const plan = await ledger.planSweep(id, 'USDT')
  await ledger.cancelSweep(plan!.id, 'signer unavailable')
  // A new plan may be made once the old one is cancelled.
  expect((await ledger.planSweep(id, 'USDT'))!.amount.toFixed(0)).toBe('4000000')
  await ledger.cancelSweep((await prisma.treasurySweep.findFirstOrThrow({ where: { network: id, cancel: { is: null } } })).id, 'test')
  await outflow(4_000_000n)
  expect(await ledger.postFinalEvents(id)).toMatchObject({ halted: true })
})

test('an outflow larger than the free treasury money is booked from quarantine next', async () => {
  const { id, ledger, asset, balance, charge, outflow } = await setup()
  await ledger.amlDecision(await charge(), 'fail')
  await charge()
  // incoming 4.12, quarantine 4.12: 6.00 leaves.
  await outflow(6_000_000n, STRANGER)
  await ledger.postFinalEvents(id)
  expect(await balance(accounts.incoming(asset))).toBe(0n)
  expect(await balance(accounts.quarantine(asset))).toBe(2_240_000n)
  expect(await balance(accounts.unexplainedOutflow(asset))).toBe(6_000_000n)
})

test('an outflow larger than everything the ledger holds halts without a posting', async () => {
  const { id, ledger, asset, charge, outflow } = await setup()
  await charge()
  const e = await outflow(9_000_000n, STRANGER)
  expect(await ledger.postFinalEvents(id)).toMatchObject({ halted: true })
  expect(await prisma.ledgerTransaction.count({ where: { chainEventId: e.id } })).toBe(0)
  expect(await prisma.ledgerIncident.count({ where: { chainEventId: e.id } })).toBe(1)
  expect(await prisma.ledgerTransaction.count({ where: { asset, kind: 'unexplained_outflow' } })).toBe(0)
})

test('after a halt in a run, later events wait', async () => {
  const { id, ledger, charge, outflow } = await setup()
  await charge()
  await outflow(1n, STRANGER)
  await prisma.chainEvent.create({
    data: { network: id, eventId: `0x${randomUUID().replaceAll('-', '')}:0`, blockHash: '0xz', blockNumber: block++, txHash: '0x1', kind: 'treasury_inflow', status: 'final', token: USDT, amount: '5', payload: {} },
  })
  expect(await ledger.postFinalEvents(id)).toMatchObject({ halted: true, suspense: 1 })
  expect(await prisma.ledgerIncident.count({ where: { network: id, kind: 'treasury_inflow' } })).toBe(0)
})

test('a shortfall outflow halts again after every clearing until a person compensates; then it is booked', async () => {
  const { id, ledger, asset, charge, outflow } = await setup()
  await charge()
  const e = await outflow(5_000_000n, STRANGER)
  expect(await ledger.postFinalEvents(id)).toMatchObject({ halted: true })
  await prisma.chainHalt.delete({ where: { network: id } })
  // Cleared without compensating: the same event halts again instead of being skipped.
  expect(await ledger.postFinalEvents(id)).toMatchObject({ halted: true })
  expect(await prisma.chainHalt.findUnique({ where: { network: id } })).not.toBeNull()
  expect(await prisma.ledgerIncident.count({ where: { chainEventId: e.id } })).toBe(1)
  // The runbook's compensating entry: the missing 0.88 was on the treasury all along.
  await prisma.$transaction(async (tx) => {
    const { writePosting } = await import('./ledger')
    await writePosting(tx, {
      idempotencyKey: `compensation:${e.id}`,
      kind: 'compensation',
      asset,
      lines: [
        { account: accounts.incoming(asset), side: 'D', amount: 880_000n },
        { account: accounts.unattributed(asset), side: 'C', amount: 880_000n },
      ],
    })
  })
  await prisma.chainHalt.delete({ where: { network: id } })
  await ledger.postFinalEvents(id)
  expect(await prisma.ledgerTransaction.count({ where: { chainEventId: e.id } })).toBe(1)
  expect(await ledger.balance(accounts.unexplainedOutflow(asset).code)).toBe(5_000_000n)
})

test('no sweep is planned on a halted network', async () => {
  const { id, ledger, charge } = await setup()
  await ledger.amlDecision(await charge(), 'pass')
  await prisma.chainHalt.create({ data: { network: id, reason: 'test', details: {} } })
  await expect(ledger.planSweep(id, 'USDT')).rejects.toThrow(LedgerStateError)
})

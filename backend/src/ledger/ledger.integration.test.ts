import { afterAll, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'

import type { EvmNetwork } from '../chains/networks'
import { createPrisma } from '../db'
import { accounts } from './accounts'
import { createLedger } from './ledger'

// Charges and stray transfers reaching the ledger from final chain events (ledger-and-aml-spec §3).
const prisma = createPrisma(Bun.env.DATABASE_URL!)
afterAll(() => prisma.$disconnect())

const USDT = '0x00000000000000000000000000000000000000aa'
const TREASURY = '0x00000000000000000000000000000000000000c1'
const OTHER = '0x00000000000000000000000000000000000000bb'

// The ledger is append-only, so every test gets its own network and merchant instead of cleanup.
async function setup() {
  const id = `lt-${randomUUID().slice(0, 8)}`
  const net = { id, tokens: { USDT: { address: USDT, decimals: 6 } }, treasuries: [TREASURY], payouts: [] } as unknown as Pick<EvmNetwork, 'id' | 'tokens' | 'treasuries' | 'payouts'>
  const ledger = createLedger({ prisma, networks: [net], log: () => {} })
  const merchant = await prisma.merchant.create({ data: { name: 'test vpn' } })
  const asset = `${id}:USDT`
  return { id, ledger, merchant, asset }
}

const ref = () => `0x${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`

let block = 1n
async function event(
  network: string,
  kind: 'charged' | 'treasury_inflow',
  fields: { amount: bigint; chargeRef?: string; mandateId?: bigint; token?: string; status?: string; treasury?: string },
) {
  const tx = `0x${randomUUID().replaceAll('-', '')}`
  return prisma.chainEvent.create({
    data: {
      network,
      eventId: `${tx}:0`,
      blockHash: `0xb${block}`,
      blockNumber: block++,
      txHash: tx,
      kind,
      status: fields.status ?? 'final',
      attribution: kind === 'treasury_inflow' ? 'unattributed' : null,
      mandateId: kind === 'charged' ? (fields.mandateId ?? 1n).toString() : null,
      token: fields.token ?? USDT,
      amount: fields.amount.toString(),
      payload: kind === 'charged' ? { chargeRef: fields.chargeRef, treasury: fields.treasury ?? TREASURY } : {},
    },
  })
}

// 4.12 USDT from the customer: price 4.00, commission 0.02, transaction fee 0.10 (spec §3.2).
function intent(network: string, merchantId: string, chargeRef: string, over: Partial<{ amount: bigint; merchantCredit: bigint; feeBearer: 'customer' | 'merchant' }> = {}) {
  return {
    network,
    chargeRef,
    mandateId: 1n,
    merchantId,
    token: USDT,
    amount: over.amount ?? 4_120_000n,
    merchantCredit: over.merchantCredit ?? 4_000_000n,
    commission: 20_000n,
    transactionFee: 100_000n,
    feeBearer: over.feeBearer ?? 'customer',
  } as const
}

async function totals(asset: string) {
  const rows = await prisma.ledgerEntry.groupBy({ by: ['side'], where: { account: { asset } }, _sum: { amount: true } })
  return Object.fromEntries(rows.map((r) => [r.side, BigInt(r._sum.amount!.toFixed(0))]))
}

test('a final charge matching its intent is split between merchant and revenue', async () => {
  const { id, ledger, merchant, asset } = await setup()
  const r = ref()
  await ledger.createChargeIntent(intent(id, merchant.id, r))
  await event(id, 'charged', { amount: 4_120_000n, chargeRef: r })

  expect(await ledger.postFinalEvents(id)).toEqual({ network: id, halted: false, posted: 1, suspense: 0 })
  expect(await ledger.balance(accounts.incoming(asset).code)).toBe(4_120_000n)
  expect(await ledger.balance(accounts.pendingAml(merchant.id, asset).code)).toBe(4_000_000n)
  expect(await ledger.balance(accounts.available(merchant.id, asset).code)).toBe(0n)
  expect(await ledger.balance(accounts.commission(asset).code)).toBe(20_000n)
  expect(await ledger.balance(accounts.transactionFee(asset).code)).toBe(100_000n)
  const t = await totals(asset)
  expect(t.D).toBe(t.C!)
})

test('running the ledger ten times posts each event once', async () => {
  const { id, ledger, merchant, asset } = await setup()
  const r = ref()
  await ledger.createChargeIntent(intent(id, merchant.id, r))
  await event(id, 'charged', { amount: 4_120_000n, chargeRef: r })
  await event(id, 'treasury_inflow', { amount: 1_000_000n })
  for (let i = 0; i < 10; i++) await ledger.postFinalEvents(id)
  expect(await prisma.ledgerTransaction.count({ where: { asset } })).toBe(2)
  expect(await ledger.balance(accounts.incoming(asset).code)).toBe(5_120_000n)
})

test('ten ledger workers at once still post each event once', async () => {
  const { id, ledger, merchant, asset } = await setup()
  for (let i = 0; i < 5; i++) {
    const r = ref()
    await ledger.createChargeIntent(intent(id, merchant.id, r))
    await event(id, 'charged', { amount: 4_120_000n, chargeRef: r })
  }
  const reports = await Promise.all(Array.from({ length: 10 }, () => ledger.postFinalEvents(id)))
  expect(reports.reduce((n, r) => n + r.posted, 0)).toBe(5)
  expect(await ledger.balance(accounts.pendingAml(merchant.id, asset).code)).toBe(20_000_000n)
})

test('an event that is only seen moves no money until it is final', async () => {
  const { id, ledger, merchant, asset } = await setup()
  const r = ref()
  await ledger.createChargeIntent(intent(id, merchant.id, r))
  const e = await event(id, 'charged', { amount: 4_120_000n, chargeRef: r, status: 'seen' })
  expect((await ledger.postFinalEvents(id)).posted).toBe(0)
  await prisma.chainEvent.update({ where: { id: e.id }, data: { status: 'final' } })
  expect((await ledger.postFinalEvents(id)).posted).toBe(1)
  expect(await ledger.balance(accounts.pendingAml(merchant.id, asset).code)).toBe(4_000_000n)
})

test('a charge without an intent, or not matching it, is parked in suspense with an incident', async () => {
  const { id, ledger, merchant, asset } = await setup()
  const cases: { reason: string; make: () => Promise<unknown> }[] = [
    { reason: 'no_intent', make: () => event(id, 'charged', { amount: 4_120_000n, chargeRef: ref() }) },
    {
      reason: 'amount_mismatch',
      make: async () => {
        const r = ref()
        await ledger.createChargeIntent(intent(id, merchant.id, r))
        await event(id, 'charged', { amount: 8_240_000n, chargeRef: r })
      },
    },
    {
      reason: 'mandate_mismatch',
      make: async () => {
        const r = ref()
        await ledger.createChargeIntent(intent(id, merchant.id, r))
        await event(id, 'charged', { amount: 4_120_000n, chargeRef: r, mandateId: 2n })
      },
    },
    {
      reason: 'token_mismatch',
      make: async () => {
        const r = ref()
        await ledger.createChargeIntent(intent(id, merchant.id, r))
        await event(id, 'charged', { amount: 4_120_000n, chargeRef: r, token: OTHER })
      },
    },
  ]
  for (const c of cases) await c.make()
  const report = await ledger.postFinalEvents(id)
  expect(report).toMatchObject({ posted: 0, suspense: 4 })
  const reasons = (await prisma.ledgerIncident.findMany({ where: { network: id } })).map((i) => (i.details as { reason: string }).reason)
  expect(reasons.sort()).toEqual(cases.map((c) => c.reason).sort())
  expect(await ledger.balance(accounts.pendingAml(merchant.id, asset).code)).toBe(0n)
  expect(await ledger.balance(accounts.unattributed(asset).code)).toBe(4_120_000n + 8_240_000n + 4_120_000n)
  // The token-mismatch charge is in its own asset, keyed by the unknown token's address.
  expect(await ledger.balance(accounts.unattributed(`${id}:${OTHER}`).code)).toBe(4_120_000n)
})

test('a charge to a treasury that is not in our config is not credited', async () => {
  const { id, ledger, merchant, asset } = await setup()
  const r = ref()
  await ledger.createChargeIntent(intent(id, merchant.id, r))
  await event(id, 'charged', { amount: 4_120_000n, chargeRef: r, treasury: '0x00000000000000000000000000000000000000f1' })
  expect(await ledger.postFinalEvents(id)).toMatchObject({ posted: 0, suspense: 1 })
  expect(await ledger.balance(accounts.pendingAml(merchant.id, asset).code)).toBe(0n)
  const incident = await prisma.ledgerIncident.findFirstOrThrow({ where: { network: id } })
  expect((incident.details as { reason: string }).reason).toBe('unknown_treasury')
})

test('one intent pays out once even if the contract emits its chargeRef twice', async () => {
  const { id, ledger, merchant, asset } = await setup()
  const r = ref()
  await ledger.createChargeIntent(intent(id, merchant.id, r))
  await event(id, 'charged', { amount: 4_120_000n, chargeRef: r })
  await event(id, 'charged', { amount: 4_120_000n, chargeRef: r })
  expect(await ledger.postFinalEvents(id)).toMatchObject({ posted: 1, suspense: 1 })
  expect(await ledger.balance(accounts.pendingAml(merchant.id, asset).code)).toBe(4_000_000n)
  const incident = await prisma.ledgerIncident.findFirstOrThrow({ where: { network: id } })
  expect((incident.details as { reason: string }).reason).toBe('intent_used')
})

test('a stray transfer to the treasury is nobody\'s money: suspense, incident, no merchant balance', async () => {
  const { id, ledger, merchant, asset } = await setup()
  await event(id, 'treasury_inflow', { amount: 1_000_000n })
  expect(await ledger.postFinalEvents(id)).toMatchObject({ posted: 0, suspense: 1 })
  expect(await ledger.balance(accounts.unattributed(asset).code)).toBe(1_000_000n)
  expect(await ledger.balance(accounts.incoming(asset).code)).toBe(1_000_000n)
  expect(await prisma.ledgerAccount.count({ where: { merchantId: merchant.id } })).toBe(0)
  expect(await prisma.ledgerIncident.count({ where: { network: id, kind: 'treasury_inflow' } })).toBe(1)
})

test('merchant pays the fees: the customer pays the price, the merchant gets price minus fees', async () => {
  const { id, ledger, merchant, asset } = await setup()
  const r = ref()
  await ledger.createChargeIntent(intent(id, merchant.id, r, { amount: 4_000_000n, merchantCredit: 3_880_000n, feeBearer: 'merchant' }))
  await event(id, 'charged', { amount: 4_000_000n, chargeRef: r })
  await ledger.postFinalEvents(id)
  expect(await ledger.balance(accounts.pendingAml(merchant.id, asset).code)).toBe(3_880_000n)
  expect(await ledger.balance(accounts.incoming(asset).code)).toBe(4_000_000n)
})

test('an intent whose split does not add up is refused by the database', async () => {
  const { id, ledger, merchant } = await setup()
  await expect(ledger.createChargeIntent(intent(id, merchant.id, ref(), { merchantCredit: 4_000_001n }))).rejects.toThrow()
})

test('a halted network posts nothing until a person clears it', async () => {
  const { id, ledger, merchant, asset } = await setup()
  const r = ref()
  await ledger.createChargeIntent(intent(id, merchant.id, r))
  await event(id, 'charged', { amount: 4_120_000n, chargeRef: r })
  await prisma.chainHalt.create({ data: { network: id, reason: 'test', details: {} } })
  expect(await ledger.postFinalEvents(id)).toMatchObject({ halted: true, posted: 0 })
  expect(await prisma.ledgerTransaction.count({ where: { asset } })).toBe(0)
  await prisma.chainHalt.delete({ where: { network: id } })
  expect((await ledger.postFinalEvents(id)).posted).toBe(1)
})

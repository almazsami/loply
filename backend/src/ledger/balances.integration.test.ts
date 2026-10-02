import { afterAll, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'

import type { EvmNetwork } from '../chains/networks'
import { createPrisma } from '../db'
import { accounts } from './accounts'
import { createLedger, InsufficientFundsError, LedgerStateError } from './ledger'

// AML decisions, holds and payout reservations (ledger-and-aml-spec §3.2, §5, §7).
const prisma = createPrisma(Bun.env.DATABASE_URL!)
afterAll(() => prisma.$disconnect())

const USDT = '0x00000000000000000000000000000000000000aa'
const TREASURY = '0x00000000000000000000000000000000000000c1'
let block = 1n

// The ledger is append-only, so every test gets its own network and merchant instead of cleanup.
async function setup() {
  const id = `lb-${randomUUID().slice(0, 8)}`
  const net = { id, tokens: { USDT: { address: USDT, decimals: 6 } }, treasuries: [TREASURY], payouts: [] } as unknown as Pick<EvmNetwork, 'id' | 'tokens' | 'treasuries' | 'payouts'>
  const ledger = createLedger({ prisma, networks: [net], log: () => {} })
  const merchant = await prisma.merchant.create({ data: { name: 'test vpn' } })
  const asset = `${id}:USDT`
  const balance = (code: { code: string }) => ledger.balance(code.code)

  /** One final 4.12 charge credited to the merchant; returns its ledger transaction id. */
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
    const tx = `0x${randomUUID().replaceAll('-', '')}`
    const e = await prisma.chainEvent.create({
      data: {
        network: id,
        eventId: `${tx}:0`,
        blockHash: `0xb${block}`,
        blockNumber: block++,
        txHash: tx,
        kind: 'charged',
        status: 'final',
        mandateId: '1',
        token: USDT,
        amount: '4120000',
        payload: { chargeRef, treasury: TREASURY },
      },
    })
    await ledger.postFinalEvents(id)
    return (await prisma.ledgerTransaction.findUniqueOrThrow({ where: { chainEventId: e.id } })).id
  }

  async function balanced() {
    const rows = await prisma.ledgerEntry.groupBy({ by: ['side'], where: { account: { asset } }, _sum: { amount: true } })
    const s = Object.fromEntries(rows.map((r) => [r.side, r._sum.amount!.toFixed(0)]))
    expect(s.D).toBe(s.C)
  }

  return { id, ledger, merchant, asset, balance, charge, balanced }
}

test('AML pass moves the merchant share from pending to available, once', async () => {
  const { ledger, merchant, asset, balance, charge, balanced } = await setup()
  const c = await charge()
  expect(await ledger.amlDecision(c, 'pass')).toBe('done')
  expect(await ledger.amlDecision(c, 'pass')).toBe('duplicate')
  expect(await balance(accounts.pendingAml(merchant.id, asset))).toBe(0n)
  expect(await balance(accounts.available(merchant.id, asset))).toBe(4_000_000n)
  // A different decision for a decided charge is a bug, not a no-op.
  await expect(ledger.amlDecision(c, 'fail')).rejects.toThrow(LedgerStateError)
  await balanced()
})

test('AML fail holds the merchant share and quarantines the whole charge; a person can release it', async () => {
  const { ledger, merchant, asset, balance, charge, balanced } = await setup()
  const c = await charge()
  await ledger.amlDecision(c, 'fail', { provider: 'test' })
  expect(await balance(accounts.hold(merchant.id, asset))).toBe(4_000_000n)
  expect(await balance(accounts.available(merchant.id, asset))).toBe(0n)
  expect(await balance(accounts.quarantine(asset))).toBe(4_120_000n)
  expect(await balance(accounts.incoming(asset))).toBe(0n)

  expect(await ledger.releaseHold(c, { decidedBy: 'owner', reason: 'false positive' })).toBe('done')
  expect(await ledger.releaseHold(c, { decidedBy: 'owner', reason: 'again' })).toBe('duplicate')
  expect(await balance(accounts.hold(merchant.id, asset))).toBe(0n)
  expect(await balance(accounts.available(merchant.id, asset))).toBe(4_000_000n)
  expect(await balance(accounts.quarantine(asset))).toBe(0n)
  expect(await balance(accounts.incoming(asset))).toBe(4_120_000n)
  await balanced()
})

test('a hold can be released only after a failed AML check', async () => {
  const { ledger, charge } = await setup()
  const c = await charge()
  await expect(ledger.releaseHold(c, { decidedBy: 'owner', reason: 'x' })).rejects.toThrow(LedgerStateError)
  await ledger.amlDecision(c, 'pass')
  await expect(ledger.releaseHold(c, { decidedBy: 'owner', reason: 'x' })).rejects.toThrow(LedgerStateError)
})

test('AML decisions apply only to credited charges', async () => {
  const { id, ledger } = await setup()
  const tx = `0x${randomUUID().replaceAll('-', '')}`
  const e = await prisma.chainEvent.create({
    data: { network: id, eventId: `${tx}:0`, blockHash: '0xb', blockNumber: block++, txHash: tx, kind: 'treasury_inflow', status: 'final', token: USDT, amount: '5', payload: {} },
  })
  await ledger.postFinalEvents(id)
  const stray = await prisma.ledgerTransaction.findUniqueOrThrow({ where: { chainEventId: e.id } })
  await expect(ledger.amlDecision(stray.id, 'pass')).rejects.toThrow(LedgerStateError)
})

test('ten payout reservations at once for a balance that covers one: exactly one passes', async () => {
  const { ledger, merchant, asset, balance, charge, balanced } = await setup()
  await ledger.amlDecision(await charge(), 'pass')
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, () => ledger.reservePayout({ requestId: randomUUID(), merchantId: merchant.id, asset, amount: 4_000_000n })),
  )
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  // Every refusal is the ledger's own answer under the lock, not the database's last line of defence.
  for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(InsufficientFundsError)
  expect(await balance(accounts.available(merchant.id, asset))).toBe(0n)
  expect(await balance(accounts.payoutReserved(merchant.id, asset))).toBe(4_000_000n)
  await balanced()
})

test('a reservation waits for a concurrent spender and then sees the money gone', async () => {
  const { ledger, merchant, asset, charge } = await setup()
  await ledger.amlDecision(await charge(), 'pass')
  const available = await prisma.ledgerAccount.findUniqueOrThrow({ where: { code: accounts.available(merchant.id, asset).code } })
  const reserved = await prisma.ledgerAccount.create({ data: { code: `${asset}:test-spender`, asset, normalSide: 'C' } })
  // A raw connection spends the whole balance and holds the account row lock while it does.
  const other = new Client({ connectionString: Bun.env.DATABASE_URL })
  await other.connect()
  try {
    await other.query('BEGIN')
    await other.query('SELECT id FROM ledger_account WHERE id = $1 FOR UPDATE', [available.id.toString()])
    const t = await other.query(`INSERT INTO ledger_transaction (idempotency_key, kind, asset, details) VALUES ($1, 'test', $2, '{}') RETURNING id`, [randomUUID(), asset])
    await other.query(`INSERT INTO ledger_entry (transaction_id, account_id, side, amount) VALUES ($1, $2, 'D', 4000000), ($1, $3, 'C', 4000000)`, [
      t.rows[0].id,
      available.id.toString(),
      reserved.id.toString(),
    ])
    const late = ledger.reservePayout({ requestId: randomUUID(), merchantId: merchant.id, asset, amount: 4_000_000n }).then(
      () => 'reserved',
      (e: Error) => e,
    )
    await Bun.sleep(300)
    await other.query('COMMIT')
    // With the lock the ledger reads the balance after the spender: a clean refusal, not a
    // database error at commit (and never a second spend).
    expect(await late).toBeInstanceOf(InsufficientFundsError)
  } finally {
    await other.end()
  }
})

test('repeating a reservation that already took the whole balance answers duplicate, not short', async () => {
  const { ledger, merchant, asset, charge } = await setup()
  await ledger.amlDecision(await charge(), 'pass')
  const requestId = randomUUID()
  const reserve = () => ledger.reservePayout({ requestId, merchantId: merchant.id, asset, amount: 4_000_000n })
  expect(await reserve()).toBe('done')
  expect(await reserve()).toBe('duplicate')
})

test('the same request id with other terms is refused; another merchant\'s id never collides', async () => {
  const { ledger, merchant, asset, charge } = await setup()
  await ledger.amlDecision(await charge(), 'pass')
  const requestId = randomUUID()
  await ledger.reservePayout({ requestId, merchantId: merchant.id, asset, amount: 1_000_000n })
  await expect(ledger.reservePayout({ requestId, merchantId: merchant.id, asset, amount: 2_000_000n })).rejects.toThrow(LedgerStateError)
  const other = await prisma.merchant.create({ data: { name: 'other' } })
  // Same id from another merchant is that merchant's own request: here it fails for lack of money,
  // not as a "duplicate" of the first merchant's reservation.
  await expect(ledger.reservePayout({ requestId, merchantId: other.id, asset, amount: 1_000_000n })).rejects.toThrow(InsufficientFundsError)
  await expect(ledger.cancelPayout(other.id, requestId)).rejects.toThrow(LedgerStateError)
})

test('pending AML money cannot be reserved for a payout', async () => {
  const { ledger, merchant, asset, charge } = await setup()
  await charge()
  await expect(ledger.reservePayout({ requestId: randomUUID(), merchantId: merchant.id, asset, amount: 1n })).rejects.toThrow(InsufficientFundsError)
})

test('a reservation is idempotent by request id and can be cancelled once', async () => {
  const { ledger, merchant, asset, balance, charge, balanced } = await setup()
  await ledger.amlDecision(await charge(), 'pass')
  const requestId = randomUUID()
  const reserve = () => ledger.reservePayout({ requestId, merchantId: merchant.id, asset, amount: 1_500_000n })
  expect(await reserve()).toBe('done')
  expect(await reserve()).toBe('duplicate')
  expect(await balance(accounts.available(merchant.id, asset))).toBe(2_500_000n)

  expect(await ledger.cancelPayout(merchant.id, requestId)).toBe('done')
  expect(await ledger.cancelPayout(merchant.id, requestId)).toBe('duplicate')
  expect(await balance(accounts.available(merchant.id, asset))).toBe(4_000_000n)
  expect(await balance(accounts.payoutReserved(merchant.id, asset))).toBe(0n)
  await expect(ledger.cancelPayout(merchant.id, randomUUID())).rejects.toThrow(LedgerStateError)
  await balanced()
})

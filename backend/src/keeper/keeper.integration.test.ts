import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import type { Hex } from 'viem'

import { ONE } from '../chains/evm/anvil-fixture'
import { createPrisma } from '../db'
import { deployWorld, DAY } from './anvil-world'
import { TRANSFER_GAS_RESERVE } from './chain-writer'
import { customerRetryMs, retryWindowMs, takeKeeperLock } from './keeper'

// The keeper against the real contract on anvil, with the real confirmation service, ledger and
// database: AGENTS.md §1 end to end, compressed in time.
const prisma = createPrisma(Bun.env.DATABASE_URL!)
let d: Awaited<ReturnType<typeof deployWorld>>
beforeAll(async () => {
  d = await deployWorld(prisma)
})
afterAll(async () => {
  d?.f.stop()
  await prisma.$disconnect()
})
const world = (...a: Parameters<typeof d.world>) => d.world(...a)
const chainNow = () => d.chainNow()
const warp = (s: number) => d.warp(s)

describe('the keeper on a real contract', () => {
  test('three periods: charged on schedule, after AML, one webhook each, never early', async () => {
    const w = await world()
    const md = await w.subscribe()
    await w.keep()
    await w.worker()
    let [c0] = await w.charges(md.id)
    expect(c0).toMatchObject({ cycle: 0, status: 'completed' })
    // Intent before the transaction; gas limit = estimate + reserve, not a multiple.
    const attempt = c0!.attempts.at(-1)!
    const intent = await prisma.chargeIntent.findUniqueOrThrow({ where: { id: attempt.chargeIntentId! } })
    expect(intent.createdAt.getTime()).toBeLessThanOrEqual(attempt.sentAt!.getTime())
    const spent = await prisma.gasSpend.findUniqueOrThrow({ where: { txHash: attempt.txHash! } })
    const headroom = BigInt(attempt.gasLimit!.toFixed(0)) - BigInt(spent.gasUsed.toFixed(0))
    expect(headroom).toBeGreaterThanOrEqual(TRANSFER_GAS_RESERVE)
    expect(await w.available()).toBe(4n * ONE)

    // Not before the next due date.
    const sentBefore = await w.nonce()
    await warp(20 * DAY)
    await w.keep()
    expect(await w.nonce()).toBe(sentBefore)
    expect(await w.charges(md.id)).toHaveLength(1)

    for (const cycle of [1, 2]) {
      const due = (await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })).nextChargeAt!
      const now = await chainNow()
      await warp(Math.ceil((due.getTime() - now.getTime()) / 1000) + 60)
      await w.keep()
      await w.worker()
      expect((await w.charges(md.id))[cycle]).toMatchObject({ cycle, status: 'completed' })
    }
    expect(await w.available()).toBe(12n * ONE)
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })).chargesDone).toBe(3)
    expect(await w.events()).toEqual(['mandate.activated', 'charge.completed', 'charge.completed', 'charge.completed'])
    // Ten more worker and keeper runs: nothing new anywhere.
    const n = await w.nonce()
    for (let i = 0; i < 10; i++) {
      await w.keep()
      await w.worker()
    }
    expect(await w.nonce()).toBe(n)
    expect(await w.events()).toHaveLength(4)
    expect(await prisma.ledgerTransaction.count({ where: { kind: 'charge', chargeIntent: { merchantId: w.merchant.merchantId } } })).toBe(3)
    ;[c0] = await w.charges(md.id)
    expect(c0!.attempts.filter((a) => a.status === 'mined')).toHaveLength(1)
  })

  test('no money: nothing is sent; retried every 6 h for 5 days, then overdue; a manual retry recovers', async () => {
    const w = await world()
    const md = await w.subscribe(0n)
    const n = await w.nonce()
    // Wall time: due dates are wall time, and other tests have pushed the chain clock months ahead.
    let now = new Date()
    await w.keep(now)
    expect(await w.nonce()).toBe(n) // the free check stopped it: no gas burnt
    let [c] = await w.charges(md.id)
    expect(c).toMatchObject({ status: 'failed', failures: 1, lastReason: 'InsufficientBalance' })
    expect(c!.nextAttemptAt!.getTime() - now.getTime()).toBe(customerRetryMs)
    // Not before the retry time.
    await w.keep(new Date(now.getTime() + customerRetryMs - 1000))
    expect((await w.charges(md.id))[0]!.failures).toBe(1)
    while ((await w.charges(md.id))[0]!.status === 'failed') {
      now = new Date((await w.charges(md.id))[0]!.nextAttemptAt!.getTime())
      await w.keep(now)
    }
    ;[c] = await w.charges(md.id)
    expect(c!.status).toBe('overdue')
    expect(now.getTime() - c!.firstFailedAt!.getTime()).toBeGreaterThanOrEqual(retryWindowMs)
    expect(await w.nonce()).toBe(n)
    await w.worker()
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })).status).toBe('overdue')
    expect(await w.events()).toEqual(['mandate.activated', 'charge.failed', 'charge.overdue'])

    // The customer tops up; the merchant retries by hand.
    await md.mint(10n * ONE)
    const retried = await w.call('POST', `/v1/charges/${c!.id}/retry`)
    expect(retried.status).toBe('failed')
    await w.keep(now)
    await w.worker()
    expect((await w.charges(md.id))[0]!.status).toBe('completed')
    const after = await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })
    expect(after.status).toBe('active')
    expect((await w.events()).at(-1)).toBe('charge.completed')
    // ADR 0007: paid after a refusal, so the next period starts from the payment, not from the old calendar.
    expect(after.billingAnchorCycle).toBe(0)
    expect(Math.abs(after.billingAnchorAt!.getTime() - Date.now())).toBeLessThan(60_000)
    expect(after.nextChargeAt!.getTime()).toBeGreaterThan(Date.now() + 27 * DAY * 1000)
  })

  test('a whole period without payment ends the subscription; nothing is charged later', async () => {
    const w = await world()
    const md = await w.subscribe(0n)
    let now = new Date()
    while (['scheduled', 'failed'].includes((await w.charges(md.id))[0]?.status ?? 'scheduled')) {
      await w.keep(now)
      const c = (await w.charges(md.id))[0]!
      if (c.nextAttemptAt) now = new Date(c.nextAttemptAt.getTime())
    }
    const c = (await w.charges(md.id))[0]!
    expect(c.status).toBe('overdue')
    // Retries ended after 5 days: still within the month, so the merchant may retry by hand.
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })).status).toBe('overdue')
    await w.keep(new Date(c.dueAt.getTime() + 30 * DAY * 1000 + 1000))
    const m = await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })
    expect(m).toMatchObject({ status: 'cancelled', cancelledBy: 'unpaid' })
    expect(await w.events()).toEqual(['mandate.activated', 'charge.failed', 'charge.overdue', 'mandate.cancelled'])
    const retry = await w.call('POST', `/v1/charges/${c.id}/retry`)
    expect(retry.error.code).toBe('mandate_not_active')
    await md.mint(100n * ONE)
    await w.keep(new Date(c.dueAt.getTime() + 90 * DAY * 1000))
    expect(await w.charges(md.id)).toHaveLength(1)
  })

  test('crash after signing, before broadcast: the same bytes go out once, one charge', async () => {
    let fail = true
    const w = await world({
      writer: (base) => ({
        ...base,
        broadcast: async (raw) => {
          if (fail) {
            fail = false
            throw new Error('network down')
          }
          return base.broadcast(raw)
        },
      }),
    })
    const md = await w.subscribe()
    const now = await chainNow()
    expect(await w.keeper.tick(now)).toMatchObject({ attempted: 'sent' })
    const [c] = await w.charges(md.id)
    expect(c!.attempts.at(-1)!.status).toBe('signed')
    await w.keep(now)
    await w.worker()
    const [after] = await w.charges(md.id)
    expect(after!.status).toBe('completed')
    expect(after!.attempts).toHaveLength(1)
    expect(after!.attempts[0]!.txHash).toBe(c!.attempts[0]!.txHash)
    expect(await prisma.chainEvent.count({ where: { network: w.network.id, kind: 'charged', mandateId: md.chainMandateId! } })).toBe(1)
  })

  test('crash between the intent and the signature: abandoned, retried with a new intent, one charge', async () => {
    let fail = true
    const w = await world({
      writer: (base) => ({
        ...base,
        sign: async (...args) => {
          if (fail) {
            fail = false
            throw new Error('process killed')
          }
          return base.sign(...args)
        },
      }),
    })
    const md = await w.subscribe()
    const now = await chainNow()
    await expect(w.keeper.tick(now)).rejects.toThrow('process killed')
    expect((await w.charges(md.id))[0]!.attempts[0]!.status).toBe('preparing')
    await w.keep(now)
    await w.worker()
    const [c] = await w.charges(md.id)
    expect(c!.attempts.map((a) => a.status)).toEqual(['abandoned', 'mined'])
    expect(c!.status).toBe('completed')
    expect(await prisma.chainEvent.count({ where: { network: w.network.id, kind: 'charged', mandateId: md.chainMandateId! } })).toBe(1)
  })

  test('a node loses the receipt of a charge that went through: never a second charge', async () => {
    // The worst node: no receipt, does not know the transaction, nonce used. Only the mandate's own
    // state on chain still tells the truth.
    const w = await world({ writer: (base) => ({ ...base, receipt: async () => null, known: async () => false }) })
    const md = await w.subscribe()
    const t0 = await chainNow()
    expect(await w.keeper.tick(t0)).toMatchObject({ attempted: 'sent' })
    const later = new Date(t0.getTime() + 11 * 60_000)
    const n = await w.nonce()
    await w.keep(later)
    await w.keep(new Date(later.getTime() + 6 * 60_000))
    expect(await w.nonce()).toBe(n)
    const [c] = await w.charges(md.id)
    expect(c!.attempts).toHaveLength(1)
    expect(c!.attempts[0]).toMatchObject({ status: 'mined', reason: 'inferred_from_mandate_state' })
    await w.worker()
    expect((await w.charges(md.id))[0]!.status).toBe('completed')
    expect(await prisma.chainEvent.count({ where: { network: w.network.id, kind: 'charged', mandateId: md.chainMandateId!, status: 'final' } })).toBe(1)
    expect(await w.available()).toBe(4n * ONE)
  })

  test('a node that cannot answer about a receipt never makes a charge look dropped', async () => {
    const w = await world({
      writer: (base) => ({
        ...base,
        receipt: async () => {
          throw new (await import('../chains/adapter')).ChainUnavailableError('429')
        },
      }),
    })
    const md = await w.subscribe()
    const t0 = await chainNow()
    await w.keeper.tick(t0)
    await expect(w.keeper.tick(new Date(t0.getTime() + 60 * 60_000))).rejects.toThrow('429')
    expect((await w.charges(md.id))[0]!.attempts.map((a) => a.status)).toEqual(['sent'])
  })

  test('the customer lowers the cap: to the price, we give up our fees; below the price, no charge', async () => {
    const w = await world()
    const md = await w.subscribe()
    await md.updateCap(4n * ONE)
    await w.keep()
    await w.worker()
    const [c] = await w.charges(md.id)
    expect(c!.status).toBe('completed')
    const intent = await prisma.chargeIntent.findUniqueOrThrow({ where: { id: c!.attempts.at(-1)!.chargeIntentId! } })
    expect([intent.amount, intent.merchantCredit, intent.commission, intent.transactionFee].map((d) => d.toFixed(0))).toEqual(['4000000', '4000000', '0', '0'])
    const view = await w.call('GET', `/v1/charges/${c!.id}`)
    expect(view).toMatchObject({ amount_charged: '4.00', merchant_amount: '4.00', commission: '0.00', transaction_fee: '0.00' })

    const other = await w.subscribe()
    await other.updateCap(3_990_000n)
    const n = await w.nonce()
    await w.keep()
    expect(await w.nonce()).toBe(n)
    expect((await w.charges(other.id))[0]).toMatchObject({ status: 'overdue', lastReason: 'cap_below_price' })
  })

  test('a charge nobody ordered stops the keeper until a person clears it', async () => {
    const w = await world()
    const md = await w.subscribe()
    // Someone with the keeper key charges outside the schedule (mandate-contract-spec §6a rule 6).
    await d.f.node.send(d.f.charge(BigInt(md.chainMandateId!.toFixed(0)), 1n * ONE, `0x${randomBytes(32).toString('hex')}` as Hex))
    await w.worker()
    const n = await w.nonce()
    expect(await w.keeper.tick(await chainNow())).toEqual({ halted: 'charge_unmatched' })
    expect(await w.nonce()).toBe(n)
    const incident = await prisma.ledgerIncident.findFirstOrThrow({ where: { network: w.network.id, kind: 'charge_unmatched' }, orderBy: { id: 'desc' } })
    await prisma.keeperHaltClear.create({ data: { network: w.network.id, clearedUpTo: incident.id, clearedBy: 'test', reason: 'reviewed' } })
    expect(await w.keeper.tick(await chainNow())).not.toHaveProperty('halted')
  })

  test('a mandate cancelled by the merchant is not charged; a halted network sends nothing', async () => {
    const w = await world()
    const md = await w.subscribe()
    await w.keeper.schedule(await chainNow())
    await w.call('DELETE', `/v1/mandates/${md.id}`)
    const n = await w.nonce()
    await w.keep()
    expect(await w.nonce()).toBe(n)
    expect((await w.charges(md.id))[0]).toMatchObject({ status: 'cancelled', lastReason: 'mandate_cancelled' })

    const live = await w.subscribe()
    await prisma.chainHalt.create({ data: { network: w.network.id, reason: 'test', details: {} } })
    try {
      expect(await w.keeper.tick(await chainNow())).toEqual({ halted: 'chain_halt' })
      expect(await w.charges(live.id)).toHaveLength(0)
    } finally {
      await prisma.chainHalt.delete({ where: { network: w.network.id } })
    }
  })

  test('AML fails: blocked, money on hold, charge.blocked and no charge.completed', async () => {
    const w = await world({ amlFails: true })
    const md = await w.subscribe()
    await w.keep()
    await w.worker()
    expect((await w.charges(md.id))[0]!.status).toBe('blocked')
    expect(await w.available()).toBe(0n)
    expect(await w.events()).toEqual(['mandate.activated', 'charge.blocked'])
    // ADR 0007 decision 2: the subscription stops; the next period is not charged.
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })).status).toBe('blocked')
    // (The keeper also charges other tests' mandates on this network, so count this mandate's charges.)
    await warp(40 * DAY)
    await w.keep(new Date(Date.now() + 40 * DAY * 1000))
    expect(await w.charges(md.id)).toHaveLength(1)
  })

  test('the plan ends after max_charges: exhausted, one mandate.exhausted', async () => {
    const w = await world({ maxCharges: 1 })
    const md = await w.subscribe()
    await w.keep()
    await w.worker()
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })).status).toBe('exhausted')
    await warp(40 * DAY)
    await w.keep()
    expect(await w.charges(md.id)).toHaveLength(1)
    expect(await w.events()).toEqual(['mandate.activated', 'charge.completed', 'mandate.exhausted'])
  })

  test('one keeper per network', async () => {
    const first = await takeKeeperLock(Bun.env.DATABASE_URL!, 'lock-test')
    const second = await takeKeeperLock(Bun.env.DATABASE_URL!, 'lock-test')
    expect(first).not.toBeNull()
    expect(second).toBeNull()
    await first!.release()
    const third = await takeKeeperLock(Bun.env.DATABASE_URL!, 'lock-test')
    expect(third).not.toBeNull()
    await third!.release()
  })
})

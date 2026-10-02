import { getAddress } from 'viem'

import type { ChainAdapter } from '../chains/adapter'
import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { Prisma } from '../generated/prisma/client'
import type { Ledger } from '../ledger/ledger'
import { recordEvent } from '../webhooks/outbox'
import { chargeView } from './charges'
import { chargeDueAt, type Period } from './periods'

/**
 * After the chain: a charge whose Charged event the ledger has posted waits for AML; the AML
 * decision completes or blocks it (webhooks-spec §1: no `charge.completed` before AML).
 *
 * AML on stage 5 is a testnet stub (stage 6 brings the provider): it passes every payer except
 * those listed, so both outcomes can be tried. It refuses to run on mainnet: there, charges wait
 * in `aml_pending` until stage 6.
 */

export type AmlDecider = { name: string; decide(payer: string): Promise<'pass' | 'fail'> }

export function stubAml(blocked: string[], testnet: boolean): AmlDecider {
  if (!testnet) throw new Error('the AML stub is for testnets only')
  const set = new Set(blocked.map((a) => a.toLowerCase()))
  return { name: 'testnet_stub', decide: async (payer) => (set.has(payer.toLowerCase()) ? 'fail' : 'pass') }
}

/** How many more charges a mandate can take before it runs out, or null if unknown. */
function chargesLeft(input: { allowance: bigint; amount: bigint; expiry: number; nextDue: Date | null; maxLeft: number | null; period: Period; nominal: number; firstChargeAt: Date; cycle: number }) {
  let left = input.amount > 0n ? Number(input.allowance / input.amount > 1000n ? 1000n : input.allowance / input.amount) : 0
  if (input.maxLeft !== null) left = Math.min(left, input.maxLeft)
  // Charges whose due date is still before the mandate's on-chain expiry.
  let byExpiry = 0
  for (let c = input.cycle; byExpiry < 3; c++) {
    if (chargeDueAt(input.firstChargeAt, c, input.period, input.nominal).getTime() / 1000 >= input.expiry) break
    byExpiry++
  }
  return Math.min(left, byExpiry)
}

/**
 * The calendar after charge `cycle` was paid (ADR 0007). Paid on the first try: the next due date
 * stays on the calendar of the anchor. Paid after a refusal (a retry, automatic or by hand): the
 * period restarts at the payment, the anchor moves there. Missed periods are never charged later.
 */
export function scheduleAfter(
  m: { billingAnchorAt: Date; billingAnchorCycle: number },
  cycle: number,
  paidAfterRefusal: boolean,
  paidAt: Date,
  period: Period,
  nominal: number,
) {
  const anchorAt = paidAfterRefusal ? paidAt : m.billingAnchorAt
  const anchorCycle = paidAfterRefusal ? cycle : m.billingAnchorCycle
  return { billingAnchorAt: anchorAt, billingAnchorCycle: anchorCycle, nextChargeAt: chargeDueAt(anchorAt, cycle + 1 - anchorCycle, period, nominal) }
}

export function createSettlement(opts: {
  prisma: DbClient
  networks: EvmNetwork[]
  ledger: Pick<Ledger, 'amlDecision'>
  aml: AmlDecider | null
  chains?: Map<string, { adapter: ChainAdapter }>
  log?: (line: Record<string, unknown>) => void
}) {
  const { prisma, networks } = opts
  const log = opts.log ?? ((line) => console.log(JSON.stringify({ service: 'settlement', ...line })))

  /** Charges whose Charged event is in the ledger move to aml_pending. One booking per charge. */
  async function linkLedger(networkId: string) {
    const rows = await prisma.$queryRaw<{ charge_id: string; ledger_tx_id: bigint; booked: bigint | null; chain_event_id: bigint }[]>`
      SELECT a.charge_id, lt.id AS ledger_tx_id, c.ledger_tx_id AS booked, lt.chain_event_id
      FROM charge_attempt a
      JOIN ledger_transaction lt ON lt.charge_intent_id = a.charge_intent_id
      JOIN charge c ON c.id = a.charge_id
      WHERE a.network = ${networkId} AND (c.ledger_tx_id IS NULL OR c.ledger_tx_id <> lt.id)`
    let linked = 0
    for (const r of rows) {
      if (r.booked !== null) {
        // Two attempts of one charge both reached the chain: the customer paid twice. A person refunds.
        // Keyed by the second charge's chain event: recorded once however often this runs.
        await prisma.ledgerIncident.createMany({
          data: [{ network: networkId, kind: 'double_charge', chainEventId: r.chain_event_id, details: { chargeId: r.charge_id, ledgerTxIds: [r.booked.toString(), r.ledger_tx_id.toString()] } }],
          skipDuplicates: true,
        })
        log({ level: 'alert', event: 'double_charge', chargeId: r.charge_id })
        continue
      }
      // Final charges are never moved back (the database refuses it, and one stuck row would stop
      // settlement for the whole network); money for a cancelled charge is a person's job.
      const { count } = await prisma.charge.updateMany({
        where: { id: r.charge_id, ledgerTxId: null, status: { notIn: ['completed', 'blocked', 'cancelled'] } },
        data: { ledgerTxId: r.ledger_tx_id, status: 'aml_pending', nextAttemptAt: null },
      })
      if (count === 0) {
        await prisma.ledgerIncident.createMany({
          data: [{ network: networkId, kind: 'charge_after_close', chainEventId: r.chain_event_id, details: { chargeId: r.charge_id, ledgerTxId: r.ledger_tx_id.toString() } }],
          skipDuplicates: true,
        })
        log({ level: 'alert', event: 'charge_after_close', chargeId: r.charge_id })
      }
      linked += count
    }
    return linked
  }

  /** AML for every charge waiting for it; then completed or blocked, with its webhook. */
  async function decide(networkId: string) {
    if (!opts.aml) return { completed: 0, blocked: 0 }
    const waiting = await prisma.charge.findMany({ where: { network: networkId, status: 'aml_pending' }, take: 100 })
    const out = { completed: 0, blocked: 0 }
    for (const c of waiting) {
      const m = await prisma.mandate.findUniqueOrThrow({ where: { id: c.mandateId } })
      const result = await opts.aml.decide(m.payerAddress!)
      // Idempotent by itself: a repeat after a crash between here and the update below is harmless.
      await opts.ledger.amlDecision(c.ledgerTxId!, result, { provider: opts.aml.name })
      const done = await finish(c.id, result)
      if (done) out[result === 'pass' ? 'completed' : 'blocked']++
    }
    return out
  }

  async function finish(chargeId: string, result: 'pass' | 'fail') {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.charge.updateMany({
        where: { id: chargeId, status: 'aml_pending' },
        data: { status: result === 'pass' ? 'completed' : 'blocked', completedAt: new Date() },
      })
      if (count === 0) return false
      const c = await tx.charge.findUniqueOrThrow({ where: { id: chargeId }, include: { attempts: true } })
      const before = await tx.mandate.findUniqueOrThrow({ where: { id: c.mandateId }, include: { plan: true } })
      // The period is paid (a blocked charge took the money too): the contract counted the cycle.
      const chargesDone = before.chargesDone + 1
      const exhausted = before.plan.maxCharges !== null && chargesDone >= before.plan.maxCharges
      const live = before.status === 'active' || before.status === 'overdue'
      const next = scheduleAfter(
        { billingAnchorAt: before.billingAnchorAt ?? before.firstChargeAt!, billingAnchorCycle: before.billingAnchorCycle },
        c.cycle,
        c.failures > 0,
        new Date(),
        before.plan.period as Period,
        before.plan.periodSeconds,
      )
      const m = await tx.mandate.update({
        where: { id: before.id },
        data: {
          chargesDone,
          ...(!live
            ? {}
            : result === 'fail'
              ? // ADR 0007 decision 2: a wallet that failed AML is not charged again until a person looks.
                { status: 'blocked', nextChargeAt: null }
              : exhausted
                ? { status: 'exhausted', nextChargeAt: null }
                : { status: 'active', ...next }),
        },
        include: { plan: true },
      })
      const type = result === 'pass' ? 'charge.completed' : 'charge.blocked'
      await recordEvent(tx, { merchantId: c.merchantId, type, dedupKey: `${type}:${c.id}`, data: await chargeView(tx, c, m, networks) })
      if (live && exhausted && result === 'pass') {
        await recordEvent(tx, {
          merchantId: m.merchantId,
          type: 'mandate.exhausted',
          dedupKey: `mandate.exhausted:${m.id}`,
          data: { mandate_id: m.id, plan_id: m.planId, customer_ref: m.customerRef, status: 'exhausted', charges_done: m.chargesDone, max_charges: m.plan.maxCharges, metadata: m.metadata },
        })
      }
      return true
    })
  }

  /**
   * `mandate.expiring` (webhooks-spec §3): the mandate can take fewer than two more charges, by
   * allowance, on-chain expiry or charge count. Sent once per mandate. Two free reads per mandate.
   */
  async function warnExpiring(networkId: string) {
    const chain = opts.chains?.get(networkId)
    const network = networks.find((n) => n.id === networkId)
    if (!chain || !network?.mandates) return 0
    const active = await prisma.mandate.findMany({ where: { network: networkId, status: 'active', chargesDone: { gt: 0 } }, include: { plan: { include: { prices: true } } }, take: 200 })
    let sent = 0
    for (const m of active) {
      if (await prisma.webhookEvent.findUnique({ where: { dedupKey: `mandate.expiring:${m.id}` } })) continue
      const offer = m.plan.prices.find((p) => p.network === m.network && p.token === m.token)!
      try {
        const [state, funds] = await Promise.all([
          chain.adapter.getMandate(`${networkId}:${network.mandates}:${m.chainMandateId!.toFixed(0)}`),
          chain.adapter.payerFunds(getAddress(offer.tokenAddress), getAddress(m.payerAddress!)),
        ])
        if (!state) continue
        const left = chargesLeft({
          allowance: funds.allowance,
          amount: BigInt(offer.amount.toFixed(0)),
          expiry: state.expiry,
          nextDue: m.nextChargeAt,
          maxLeft: m.plan.maxCharges === null ? null : m.plan.maxCharges - m.chargesDone,
          period: m.plan.period as Period,
          nominal: m.plan.periodSeconds,
          firstChargeAt: m.firstChargeAt!,
          cycle: m.chargesDone,
        })
        if (left >= 2) continue
        await prisma.$transaction((tx) =>
          recordEvent(tx, {
            merchantId: m.merchantId,
            type: 'mandate.expiring',
            dedupKey: `mandate.expiring:${m.id}`,
            data: { mandate_id: m.id, plan_id: m.planId, customer_ref: m.customerRef, status: m.status, charges_left: left, charges_done: m.chargesDone, max_charges: m.plan.maxCharges, metadata: m.metadata },
          }),
        )
        sent++
      } catch {
        // The chain did not answer: next pass.
      }
    }
    return sent
  }

  /**
   * Charges that went on chain but were never booked (a reorg took the block and the transaction did
   * not come back, or an event was missed): nothing moves them on by itself, so a person must look.
   */
  async function stuck(networkId: string, olderThanMs = 30 * 60_000) {
    const rows = await prisma.charge.findMany({ where: { network: networkId, status: 'confirming', updatedAt: { lt: new Date(Date.now() - olderThanMs) } }, select: { id: true } })
    for (const r of rows) log({ level: 'alert', event: 'charge_stuck_confirming', network: networkId, chargeId: r.id })
    return rows.length
  }

  async function run(networkId: string) {
    await stuck(networkId)
    const linked = await linkLedger(networkId)
    const decided = await decide(networkId)
    const expiring = await warnExpiring(networkId)
    return { linked, ...decided, expiring }
  }

  return { linkLedger, decide, warnExpiring, stuck, run }
}

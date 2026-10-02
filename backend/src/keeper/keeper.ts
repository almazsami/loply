import { randomBytes } from 'node:crypto'
import type { Hex } from 'viem'

import { newId } from '../api/secrets'
import type { ChainAdapter, ChargeReason } from '../chains/adapter'
import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { Prisma } from '../generated/prisma/client'
import type { Ledger } from '../ledger/ledger'
import { recordEvent } from '../webhooks/outbox'
import { chargeView } from '../billing/charges'
import { boundTerms } from '../billing/mandates'
import type { ChainWriter } from './chain-writer'

/**
 * The keeper (ADR 0001 §5, ADR 0002, mandate-contract-spec §6a). One process per network, one
 * transaction in flight at a time. For every due charge, in this order:
 *   1. free check `previewCharge` (eth_call): nothing that would fail is ever sent;
 *   2. the charge intent and the attempt are written (ledger-and-aml-spec §3.1);
 *   3. gas limit = estimate + 100 000 (TRANSFER_GAS_RESERVE), never a multiple;
 *   4. the transaction is signed and stored, then broadcast. After a crash the same bytes are sent
 *      again: a retry can never become a second charge.
 * Customer failures (no funds, no allowance) are retried every 6 h for 5 days, then the charge is
 * overdue (ADR 0001 §5). System failures (paused, node down, no gas) never count against the customer.
 */

type Tx = Prisma.TransactionClient

export const customerRetryMs = 6 * 3600 * 1000
export const retryWindowMs = 5 * 24 * 3600 * 1000
const systemRetryMs = 5 * 60 * 1000
/** A sent transaction with no receipt whose nonce was used by another one, for this long, is dropped. */
const dropAfterMs = 10 * 60 * 1000
const rebroadcastAfterMs = 60 * 1000
const stuckAfterMs = 15 * 60 * 1000

// Everything else (paused, node down, token not allowed, unknown) is ours, not the customer's.
const customerReasons = new Set<ChargeReason>(['InsufficientBalance', 'InsufficientAllowance', 'AmountAboveCap'])

export type KeeperOptions = {
  prisma: DbClient
  network: EvmNetwork
  adapter: ChainAdapter
  writer: ChainWriter
  ledger: Pick<Ledger, 'createChargeIntent'>
  checkoutBaseUrl: string
  log?: (line: Record<string, unknown>) => void
}

export function createKeeper(opts: KeeperOptions) {
  const { prisma, network, adapter, writer } = opts
  const log = opts.log ?? ((line) => console.log(JSON.stringify({ service: 'keeper', network: network.id, ...line })))
  const ref = (chainMandateId: Prisma.Decimal) => `${network.id}:${network.mandates}:${chainMandateId.toFixed(0)}`
  /** Mandates bound on another (retired) contract are never charged here: their ids mean other payers. */
  const contract = network.mandates?.toLowerCase() ?? null
  const units = (d: Prisma.Decimal) => BigInt(d.toFixed(0))

  /** Why the keeper must not send now, or null. */
  async function haltReason(): Promise<string | null> {
    if (await prisma.chainHalt.findUnique({ where: { network: network.id } })) return 'chain_halt'
    // mandate-contract-spec §6a rule 6: a Charged nobody ordered means the keeper key may be stolen.
    const [last] = await prisma.ledgerIncident.findMany({ where: { network: network.id, kind: 'charge_unmatched' }, orderBy: { id: 'desc' }, take: 1 })
    if (!last) return null
    const [cleared] = await prisma.keeperHaltClear.findMany({ where: { network: network.id }, orderBy: { clearedUpTo: 'desc' }, take: 1 })
    return cleared && cleared.clearedUpTo >= last.id ? null : 'charge_unmatched'
  }

  /** Opens the next charge of every active mandate that is due. */
  async function schedule(now: Date) {
    const due = await prisma.mandate.findMany({
      where: { network: network.id, contractAddress: contract, status: 'active', nextChargeAt: { lte: now } },
      include: { plan: { include: { prices: true } } },
      take: 100,
    })
    let created = 0
    for (const m of due) {
      const cycle = await prisma.charge.count({ where: { mandateId: m.id } })
      const bound = boundTerms(m)
      const offer = m.plan.prices.find((p) => p.network === bound.network && p.token === bound.token)!
      try {
        await prisma.charge.create({
          data: {
            id: newId('ch'),
            merchantId: m.merchantId,
            mandateId: m.id,
            network: bound.network,
            cycle,
            // The mandate's next due date is the source of truth (it may have been rebased, settlement.ts).
            dueAt: m.nextChargeAt!,
            status: 'scheduled',
            amount: offer.amount,
            merchantCredit: offer.merchantCredit,
            commission: offer.commission,
            transactionFee: offer.transactionFee,
          },
        })
        created++
      } catch (error) {
        // The database allows one open charge per mandate and one charge per cycle: already there.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') continue
        throw error
      }
    }
    return created
  }

  type ChargeRow = Prisma.ChargeGetPayload<{ include: { attempts: true } }>

  async function emit(tx: Tx, charge: { id: string }, type: 'charge.failed' | 'charge.overdue', dedup: string) {
    const c = await tx.charge.findUniqueOrThrow({ where: { id: charge.id }, include: { attempts: true } })
    const m = await tx.mandate.findUniqueOrThrow({ where: { id: c.mandateId }, include: { plan: true } })
    await recordEvent(tx, { merchantId: c.merchantId, type, dedupKey: dedup, data: await chargeView(tx, c, m, [network]) })
  }

  /** A customer-side failure: retry in 6 h for 5 days from the first failure, then overdue. */
  async function customerFailure(charge: ChargeRow, reason: string, now: Date) {
    await prisma.$transaction(async (tx) => {
      const first = charge.firstFailedAt ?? now
      const failures = charge.failures + 1
      // ADR 0008: retries every 6 h for the mandate's retry_days, then the subscription is cancelled.
      const mandate = await tx.mandate.findUniqueOrThrow({ where: { id: charge.mandateId }, include: { plan: true } })
      const window = mandate.retryDays * 86_400_000
      const overdue = now.getTime() + customerRetryMs > first.getTime() + window
      await tx.charge.update({
        where: { id: charge.id },
        data: {
          status: overdue ? 'overdue' : 'failed',
          failures,
          firstFailedAt: first,
          lastReason: reason,
          nextAttemptAt: overdue ? null : new Date(now.getTime() + customerRetryMs),
        },
      })
      // One charge.failed per charge (the first refusal), then charge.overdue when retries end.
      if (failures === 1) await emit(tx, charge, 'charge.failed', `charge.failed:${charge.id}`)
      if (overdue) {
        await emit(tx, charge, 'charge.overdue', `charge.overdue:${charge.id}:${failures}`)
        const { count } = await tx.mandate.updateMany({
          where: { id: charge.mandateId, status: { in: ['active', 'overdue'] } },
          data: { status: 'cancelled', cancelledBy: 'unpaid', cancelledAt: now, nextChargeAt: null },
        })
        if (count === 1) {
          await recordEvent(tx, {
            merchantId: mandate.merchantId,
            type: 'mandate.cancelled',
            dedupKey: `mandate.cancelled:${mandate.id}`,
            data: { mandate_id: mandate.id, plan_id: mandate.planId, customer_ref: mandate.customerRef, status: 'cancelled', cancelled_by: 'unpaid', charges_done: mandate.chargesDone, max_charges: mandate.plan.maxCharges, metadata: mandate.metadata },
          })
        }
      }
    })
    log({ level: 'info', event: 'customer_failure', chargeId: charge.id, reason })
  }

  async function systemDelay(charge: ChargeRow, reason: string, now: Date, until?: Date) {
    await prisma.charge.update({
      where: { id: charge.id },
      data: { status: charge.failures > 0 ? 'failed' : 'scheduled', lastReason: reason, nextAttemptAt: until ?? new Date(now.getTime() + systemRetryMs) },
    })
    log({ level: 'warn', event: 'system_delay', chargeId: charge.id, reason })
  }

  /** The mandate itself is over (expired, exhausted): the charge will never happen. */
  async function terminal(charge: ChargeRow, reason: 'MandateExpired' | 'ChargesExhausted') {
    await prisma.$transaction(async (tx) => {
      if (reason === 'MandateExpired') {
        await tx.charge.update({ where: { id: charge.id }, data: { status: 'overdue', lastReason: reason, nextAttemptAt: null } })
        await tx.mandate.update({ where: { id: charge.mandateId }, data: { status: 'expired', nextChargeAt: null } })
        await emit(tx, charge, 'charge.overdue', `charge.overdue:${charge.id}:expired`)
      } else {
        await tx.charge.update({ where: { id: charge.id }, data: { status: 'cancelled', lastReason: reason, nextAttemptAt: null } })
        const m = await tx.mandate.update({ where: { id: charge.mandateId }, data: { status: 'exhausted', nextChargeAt: null }, include: { plan: true } })
        await recordEvent(tx, { merchantId: m.merchantId, type: 'mandate.exhausted', dedupKey: `mandate.exhausted:${m.id}`, data: { mandate_id: m.id, plan_id: m.planId, customer_ref: m.customerRef, status: 'exhausted', charges_done: m.chargesDone, max_charges: m.plan.maxCharges, metadata: m.metadata } })
      }
    })
  }

  /**
   * The amount to charge given the on-chain cap (ADR 0001 §3, ADR 0002 decision 2): a cap below the
   * full amount but not below the merchant's share is charged in full up to the cap and we give up
   * our fees, transaction fee first; a cap below the merchant's share is not charged at all.
   */
  function fitToCap(charge: ChargeRow, cap: bigint) {
    const amount = units(charge.amount)
    const merchantCredit = units(charge.merchantCredit)
    let commission = units(charge.commission)
    let transactionFee = units(charge.transactionFee)
    if (cap >= amount) return { amount, merchantCredit, commission, transactionFee }
    if (cap < merchantCredit) return null
    let short = amount - cap
    const fromFee = short < transactionFee ? short : transactionFee
    transactionFee -= fromFee
    short -= fromFee
    commission -= short
    return { amount: cap, merchantCredit, commission, transactionFee }
  }

  /** Takes the next due charge, checks it for free and, if it would pass, sends it. */
  async function attemptNext(now: Date) {
    const [charge] = await prisma.charge.findMany({
      where: { network: network.id, status: { in: ['scheduled', 'failed'] }, OR: [{ nextAttemptAt: null, dueAt: { lte: now } }, { nextAttemptAt: { lte: now } }] },
      include: { attempts: true },
      orderBy: { dueAt: 'asc' },
      take: 1,
    })
    if (!charge) return null
    const mandate = await prisma.mandate.findUniqueOrThrow({ where: { id: charge.mandateId }, include: { plan: true } })
    // mandate-contract-spec §6a rule 3: an earlier attempt that reached the chain after all is never
    // retried with a new chargeRef: wait for the confirmation service to book it. Checked before the
    // mandate status: money that already moved is booked even if the mandate was cancelled since.
    const refs = charge.attempts.flatMap((a) => (a.chargeRef ? [a.chargeRef] : []))
    if (refs.length > 0) {
      const seen = await prisma.chainEvent.findFirst({
        where: { network: network.id, kind: 'charged', status: { in: ['seen', 'final'] }, OR: refs.map((r) => ({ payload: { path: ['chargeRef'], equals: r } })) },
      })
      if (seen) {
        await prisma.charge.update({ where: { id: charge.id }, data: { status: 'confirming', txHash: seen.txHash, nextAttemptAt: null } })
        log({ level: 'alert', event: 'earlier_attempt_on_chain', chargeId: charge.id })
        return 'confirming'
      }
    }

    if (!['active', 'overdue'].includes(mandate.status) || mandate.chainMandateId === null) {
      await prisma.charge.update({ where: { id: charge.id }, data: { status: 'cancelled', lastReason: `mandate_${mandate.status}`, nextAttemptAt: null } })
      return 'cancelled'
    }
    if (mandate.contractAddress !== contract) {
      log({ level: 'alert', event: 'mandate_on_retired_contract', chargeId: charge.id, contract: mandate.contractAddress })
      return systemDelay(charge, 'retired_contract', now).then(() => 'system')
    }
    const state = await adapter.getMandate(ref(mandate.chainMandateId)).catch(() => undefined)
    if (state === undefined) return systemDelay(charge, 'ChainUnavailable', now).then(() => 'system')
    if (state === null) return systemDelay(charge, 'MandateNotFound', now).then(() => 'system')
    const split = fitToCap(charge, state.capPerPeriod)
    if (!split) {
      // ADR 0002 decision 2: the customer lowered the cap below the price: no charge. A refusal like
      // any other (ADR 0008): the customer may raise it back within the retry window.
      await customerFailure(charge, 'cap_below_price', now)
      return 'cap_below_price'
    }
    const [preview] = await adapter.previewCharges([{ mandate: ref(mandate.chainMandateId), amount: split.amount, chargeRef: '0x' }])
    const reason = preview!.ok ? null : preview!.reason
    if (reason !== null) {
      await prisma.chargeAttempt.create({ data: { chargeId: charge.id, network: network.id, status: 'preview_failed', reason, amount: split.amount.toString() } })
      if (reason === 'MandateExpired' || reason === 'ChargesExhausted') await terminal(charge, reason)
      else if (reason === 'PeriodLimitExceeded' && state.windowStart !== null) {
        // Early for the on-chain period (a late previous charge): wait until it opens, no penalty.
        await systemDelay(charge, reason, now, new Date((state.windowStart + state.period) * 1000 + 1000))
      } else if (customerReasons.has(reason)) await customerFailure(charge, reason, now)
      else await systemDelay(charge, reason, now)
      return reason
    }

    // Enough gas for the worst case at today's prices, or nothing is signed.
    const chargeRef = `0x${randomBytes(32).toString('hex')}` as Hex
    const call = { mandateId: units(mandate.chainMandateId), amount: split.amount, chargeRef }
    let gas: bigint
    let fees: Awaited<ReturnType<ChainWriter['fees']>>
    try {
      gas = await writer.gasLimit(call)
      fees = await writer.fees()
    } catch {
      return systemDelay(charge, 'estimate_failed', now).then(() => 'system')
    }
    if ((await writer.nativeBalance().catch(() => 0n)) < gas * fees.maxFeePerGas) {
      log({ level: 'alert', event: 'keeper_out_of_gas' })
      return systemDelay(charge, 'keeper_out_of_gas', now).then(() => 'system')
    }

    // Intent and attempt first: if the process dies after this, no transaction exists yet.
    const attempt = await prisma.$transaction(async (tx) => {
      const intent = await opts.ledger.createChargeIntent(
        {
          network: network.id,
          chargeRef,
          mandateId: call.mandateId,
          merchantId: charge.merchantId,
          token: (await tx.planPrice.findFirstOrThrow({ where: { planId: mandate.planId, network: network.id, token: boundTerms(mandate).token } })).tokenAddress,
          amount: split.amount,
          merchantCredit: split.merchantCredit,
          commission: split.commission,
          transactionFee: split.transactionFee,
          feeBearer: mandate.plan.feeBearer as 'customer' | 'merchant',
        },
        tx,
      )
      await tx.charge.update({ where: { id: charge.id }, data: { status: 'processing', nextAttemptAt: null } })
      return tx.chargeAttempt.create({ data: { chargeId: charge.id, network: network.id, status: 'preparing', chargeIntentId: intent.id, chargeRef, amount: split.amount.toString() } })
    })

    const nonce = await writer.pendingNonce()
    const signed = await writer.sign(call, nonce, gas, fees)
    await prisma.chargeAttempt.update({ where: { id: attempt.id }, data: { status: 'signed', rawTx: signed.raw, txHash: signed.hash, nonce, gasLimit: gas.toString() } })
    await send(attempt.id, signed.raw)
    log({ level: 'info', event: 'sent', chargeId: charge.id, attemptId: attempt.id.toString(), txHash: signed.hash })
    return 'sent'
  }

  async function send(attemptId: bigint, raw: Hex) {
    try {
      await writer.broadcast(raw)
      await prisma.chargeAttempt.update({ where: { id: attemptId }, data: { status: 'sent', sentAt: new Date() } })
    } catch {
      // Stays `signed`: the next tick sends the same bytes again.
      log({ level: 'warn', event: 'broadcast_failed', attemptId: attemptId.toString() })
    }
  }

  /** Settles the in-flight attempt, if any. Returns true while one is still in flight. */
  async function resolveInFlight(now: Date): Promise<boolean> {
    const a = await prisma.chargeAttempt.findFirst({ where: { network: network.id, status: { in: ['preparing', 'signed', 'sent'] } }, include: { charge: { include: { attempts: true } } } })
    if (!a) return false
    if (a.status === 'preparing') {
      // Died between the intent and the signature: no transaction exists. The intent stays unused.
      await prisma.$transaction([
        prisma.chargeAttempt.update({ where: { id: a.id }, data: { status: 'abandoned', reason: 'not_signed' } }),
        prisma.charge.update({ where: { id: a.chargeId }, data: { status: a.charge.failures > 0 ? 'failed' : 'scheduled', nextAttemptAt: now } }),
      ])
      return false
    }
    const hash = a.txHash as Hex
    // The ledger may already have booked this charge (aml_pending, completed): the attempt's outcome
    // is still recorded, but the charge is never moved back.
    const owned = a.charge.status === 'processing'
    const r = await writer.receipt(hash, a.chargeRef as Hex)
    if (r) {
      await prisma.gasSpend.createMany({
        data: [{ network: network.id, txHash: hash, purpose: 'charge', gasUsed: r.gasUsed.toString(), effectiveGasPrice: r.effectiveGasPrice.toString(), feeWei: (r.gasUsed * r.effectiveGasPrice).toString() }],
        skipDuplicates: true,
      })
      if (r.status === 'success' && r.outcome?.kind === 'charged') {
        await prisma.$transaction([
          prisma.chargeAttempt.update({ where: { id: a.id }, data: { status: 'mined' } }),
          // Conditional: the ledger may have booked it already (aml_pending); never step back.
          prisma.charge.updateMany({ where: { id: a.chargeId, status: 'processing' }, data: { status: 'confirming', txHash: hash } }),
        ])
        return false
      }
      const reason = r.status === 'reverted' ? 'reverted' : r.outcome?.kind === 'charge_failed' ? r.outcome.reason : 'no_event'
      await prisma.chargeAttempt.update({ where: { id: a.id }, data: { status: r.status === 'reverted' ? 'reverted' : 'failed_onchain', reason } })
      if (r.status === 'reverted' || reason === 'no_event') log({ level: 'alert', event: 'charge_tx_failed', attemptId: a.id.toString(), reason })
      if (!owned) return false
      // Funds moved between the free check and the block: the customer's failure. Anything else is ours.
      if (customerReasons.has(reason as ChargeReason)) await customerFailure(a.charge, reason, now)
      else await systemDelay(a.charge, reason, now)
      return false
    }
    // No receipt. "Dropped" needs every sign at once, each a definite answer (a failed read throws):
    // long enough, its nonce used, the node does not know the transaction, and the mandate shows no
    // charge since it was sent. Calling a mined charge dropped would charge the customer twice.
    const sentAt = a.sentAt ?? a.updatedAt
    if (now.getTime() - sentAt.getTime() > dropAfterMs && (await writer.latestNonce()) > a.nonce! && !(await writer.known(hash))) {
      const m = await prisma.mandate.findUniqueOrThrow({ where: { id: a.charge.mandateId } })
      const state = m.chainMandateId && m.contractAddress === contract ? await adapter.getMandate(ref(m.chainMandateId)) : null
      if (state && state.windowStart !== null && state.windowStart * 1000 >= sentAt.getTime() - 120_000 && state.chargedInWindow > 0n) {
        // Something was charged after we sent: assume it was ours and wait for its event.
        await prisma.$transaction([
          prisma.chargeAttempt.update({ where: { id: a.id }, data: { status: 'mined', reason: 'inferred_from_mandate_state' } }),
          prisma.charge.updateMany({ where: { id: a.chargeId, status: 'processing' }, data: { status: 'confirming', txHash: hash } }),
        ])
        log({ level: 'alert', event: 'receipt_missing_but_charged', attemptId: a.id.toString() })
        return false
      }
      await prisma.chargeAttempt.update({ where: { id: a.id }, data: { status: 'dropped', reason: 'nonce_used' } })
      log({ level: 'alert', event: 'dropped', attemptId: a.id.toString() })
      if (owned) await systemDelay(a.charge, 'dropped', now)
      return false
    }
    if (a.status === 'signed' || now.getTime() - sentAt.getTime() > rebroadcastAfterMs) await send(a.id, a.rawTx as Hex)
    // Not mined for long (tip too low for the network now): every charge of this network waits behind
    // it. Fee replacement is not built yet (security review stage 5, #6): a person must look.
    if (now.getTime() - sentAt.getTime() > stuckAfterMs) log({ level: 'alert', event: 'keeper_tx_stuck', attemptId: a.id.toString() })
    return true
  }

  /**
   * ADR 0007: a whole period without payment ends the subscription. An overdue charge whose period
   * is over (due date + one period) cancels its mandate, reason `unpaid`; it is never charged later.
   */
  async function endUnpaid(now: Date) {
    const overdue = await prisma.mandate.findMany({ where: { network: network.id, status: 'overdue' }, include: { plan: true } })
    let ended = 0
    for (const m of overdue) {
      const open = await prisma.charge.findFirst({ where: { mandateId: m.id, status: { in: ['overdue', 'failed'] } }, orderBy: { cycle: 'desc' } })
      if (!open || now.getTime() < open.dueAt.getTime() + m.plan.periodSeconds * 1000) continue
      await prisma.$transaction(async (tx) => {
        const { count } = await tx.mandate.updateMany({ where: { id: m.id, status: 'overdue' }, data: { status: 'cancelled', cancelledBy: 'unpaid', cancelledAt: now, nextChargeAt: null } })
        if (count === 0) return
        await tx.charge.updateMany({ where: { id: open.id, status: 'failed' }, data: { status: 'overdue', nextAttemptAt: null } })
        await recordEvent(tx, {
          merchantId: m.merchantId,
          type: 'mandate.cancelled',
          dedupKey: `mandate.cancelled:${m.id}`,
          data: { mandate_id: m.id, plan_id: m.planId, customer_ref: m.customerRef, status: 'cancelled', cancelled_by: 'unpaid', charges_done: m.chargesDone, max_charges: m.plan.maxCharges, metadata: m.metadata },
        })
        ended++
      })
    }
    return ended
  }

  /** One keeper step. Safe to call any number of times. */
  async function tick(now = new Date()) {
    const halted = await haltReason()
    if (halted) return { halted }
    await endUnpaid(now)
    if (await resolveInFlight(now)) return { inFlight: true }
    const scheduled = await schedule(now)
    const attempted = await attemptNext(now)
    return { scheduled, attempted }
  }

  return { tick, schedule, attemptNext, resolveInFlight, haltReason, fitToCap, endUnpaid }
}

export type Keeper = ReturnType<typeof createKeeper>

/**
 * The keeper of a network runs once: a second process for the same network refuses to start. The
 * lock lives on its own connection (not the pool), held for the life of the process.
 */
export async function takeKeeperLock(databaseUrl: string, networkId: string) {
  const { Client } = await import('pg')
  const client = new Client({ connectionString: databaseUrl })
  await client.connect()
  const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [`keeper:${networkId}`])
  if (rows[0]?.locked !== true) {
    await client.end()
    return null
  }
  return { release: () => client.end() }
}

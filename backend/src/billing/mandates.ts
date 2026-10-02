import { createHash, randomBytes } from 'node:crypto'

import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { Prisma } from '../generated/prisma/client'
import { newId } from '../api/secrets'
import { recordEvent } from '../webhooks/outbox'
import { maxRetryDays, onchainPeriodSeconds } from './periods'

type Tx = Prisma.TransactionClient
type MandateRow = Prisma.MandateGetPayload<{ include: { plan: true } }>

/** How long a sign_url accepts a new on-chain mandate. */
export const linkLifetimeMs = 24 * 3600 * 1000
/** An on-chain mandate seen before the link expired still binds while it waits for finality. */
const expiryGraceMs = 3600 * 1000

export class MandateError extends Error {
  override name = 'MandateError'
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** The bytes32 the payer's createMandate carries. The chain never sees the sign_url token itself. */
export function checkoutRefOf(token: string) {
  return `0x${createHash('sha256').update(`loply:checkout:${token}`).digest('hex')}`
}

/** Network, token and terms of a bound mandate. An open-network one has none until bound (ADR 0009). */
export function boundTerms(m: {
  id: string
  network: string | null
  token: string | null
  expectedPrice: Prisma.Decimal | null
  expectedCap: Prisma.Decimal | null
}) {
  if (m.network === null || m.token === null || m.expectedPrice === null || m.expectedCap === null) {
    throw new Error(`mandate ${m.id} has no network yet`)
  }
  return { network: m.network, token: m.token, expectedPrice: m.expectedPrice, expectedCap: m.expectedCap }
}

export function mandateView(m: MandateRow, networks: EvmNetwork[], checkoutBaseUrl: string) {
  return {
    mandate_id: m.id,
    plan_id: m.planId,
    status: m.status,
    network: m.network === null ? null : (networks.find((n) => n.id === m.network)?.chain ?? m.network),
    token: m.token,
    customer_ref: m.customerRef,
    sign_url: `${checkoutBaseUrl}${m.checkoutToken}`,
    expires_at: m.linkExpiresAt.toISOString(),
    success_url: m.successUrl,
    payer_address: m.payerAddress,
    charges_done: m.chargesDone,
    max_charges: m.plan.maxCharges,
    retry_days: m.retryDays,
    next_charge_at: m.status === 'active' ? (m.nextChargeAt?.toISOString() ?? null) : null,
    activated_at: m.activatedAt?.toISOString() ?? null,
    cancelled_at: m.cancelledAt?.toISOString() ?? null,
    cancelled_by: m.cancelledBy,
    metadata: m.metadata,
    created_at: m.createdAt.toISOString(),
  }
}

export type CreateMandateInput = {
  merchantId: string
  planId: string
  /** Null: the payer picks it on the checkout page (ADR 0009). */
  network: EvmNetwork | null
  token: string | null
  customerRef: string
  successUrl: string | null
  metadata: Record<string, unknown>
  /** ADR 0008: overrides the plan's retry_days for this sign_url. */
  retryDays?: number | null
}

/** Creates a pending mandate with its sign_url, inside the caller's transaction (idempotent POST). */
export async function createPendingMandate(tx: Tx, input: CreateMandateInput) {
  const plan = await tx.plan.findFirst({ where: { id: input.planId, merchantId: input.merchantId }, include: { prices: true } })
  if (!plan) throw new MandateError('plan_not_found', 'Plan not found')
  if (plan.archivedAt) throw new MandateError('plan_archived', 'The plan is archived: no new subscriptions')
  let price: (typeof plan.prices)[number] | null = null
  if (input.network) {
    const offers = plan.prices.filter((p) => p.network === input.network!.id)
    if (offers.length === 0) throw new MandateError('network_not_in_plan', 'The plan is not offered on this network')
    price = (input.token ? offers.find((p) => p.token === input.token) : offers.length === 1 ? offers[0] : undefined) ?? null
    if (!price) {
      throw new MandateError(input.token ? 'token_not_in_plan' : 'token_required', input.token ? 'The plan is not offered in this token' : 'The plan has several tokens on this network: name one')
    }
  } else if (input.token) {
    throw new MandateError('network_required', 'A token can only be fixed together with a network')
  } else if (plan.prices.length === 0) {
    throw new MandateError('network_not_in_plan', 'The plan is not offered on any network')
  }
  const merchant = await tx.merchant.findUniqueOrThrow({ where: { id: input.merchantId } })
  const expectedPeriod = onchainPeriodSeconds(plan.periodSeconds, merchant.periodToleranceSeconds)
  const maxRetry = maxRetryDays(plan.periodSeconds, expectedPeriod)
  if (input.retryDays != null && input.retryDays > maxRetry) throw new MandateError('retry_days_too_long', `retry_days can be at most ${maxRetry} for this plan`)
  const token = randomBytes(18).toString('base64url')
  return tx.mandate.create({
    data: {
      id: newId('md'),
      merchantId: input.merchantId,
      planId: plan.id,
      network: input.network?.id ?? null,
      token: price?.token ?? null,
      customerRef: input.customerRef,
      successUrl: input.successUrl,
      metadata: input.metadata as Prisma.InputJsonValue,
      status: 'pending',
      checkoutToken: token,
      checkoutRef: checkoutRefOf(token),
      linkExpiresAt: new Date(Date.now() + linkLifetimeMs),
      expectedPrice: price?.price ?? null,
      expectedCap: price?.cap ?? null,
      expectedPeriod,
      expectedMaxCycles: plan.maxCharges ?? 0,
      retryDays: Math.min(input.retryDays ?? plan.retryDays, maxRetry),
    },
    include: { plan: true },
  })
}

/** Merchant cancels in the backend only (ADR 0002, decision 3): the keeper simply stops charging. */
export async function cancelByMerchant(prisma: DbClient, merchantId: string, id: string, view: (m: MandateRow) => Record<string, unknown>) {
  return prisma.$transaction(async (tx) => {
    // Row lock: a cancel and an activation of the same mandate queue up instead of racing.
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM mandate WHERE id = ${id} AND merchant_id = ${merchantId} FOR UPDATE`
    if (locked.length === 0) return null
    const m = await tx.mandate.findUniqueOrThrow({ where: { id }, include: { plan: true } })
    if (!['pending', 'active', 'overdue'].includes(m.status)) return m
    const updated = await tx.mandate.update({
      where: { id },
      data: { status: 'cancelled', cancelledAt: new Date(), cancelledBy: 'merchant', nextChargeAt: null },
      include: { plan: true },
    })
    // A pending link that nobody signed is not a subscription the merchant needs to hear about.
    if (m.status !== 'pending') {
      await recordEvent(tx, { merchantId, type: 'mandate.cancelled', dedupKey: `mandate.cancelled:${id}`, data: view(updated) })
    }
    return updated
  })
}

/**
 * The payer cancels by link (checkout §6, ADR 0005 decision 2), once the caller has checked who is
 * asking. Like the merchant's cancel: the backend stops, the chain is untouched (the page offers
 * the payer to revoke on chain too). Returns null when there is nothing to cancel.
 */
export async function cancelByPayerLink(tx: Tx, id: string, view: (m: MandateRow) => Record<string, unknown>) {
  await tx.$queryRaw`SELECT id FROM mandate WHERE id = ${id} FOR UPDATE`
  const m = await tx.mandate.findUniqueOrThrow({ where: { id }, include: { plan: true } })
  if (!['active', 'overdue', 'blocked'].includes(m.status)) return null
  const cancelled = await tx.mandate.update({
    where: { id },
    data: { status: 'cancelled', cancelledAt: new Date(), cancelledBy: 'payer', nextChargeAt: null },
    include: { plan: true },
  })
  await recordEvent(tx, { merchantId: m.merchantId, type: 'mandate.cancelled', dedupKey: `mandate.cancelled:${id}`, data: view(cancelled) })
  return cancelled
}

type ChainEventRow = Prisma.ChainEventGetPayload<object>

type CreatedPayload = {
  mandateId: string
  payer: string
  token: string
  price: string
  capPerPeriod: string
  period: number
  maxCycles: number
  expiry: number
  checkoutRef: string
}

/**
 * Acts on final mandate events of one network (mandate-contract-spec §6a, rules 4-5):
 * - `mandate_created` binds a pending mandate whose checkoutRef it carries, only if every term
 *   matches the plan: token, price exactly, cap between the charge amount and the plan's cap,
 *   period and charge count exactly. checkoutRef is public (mempool), so the first mandate that
 *   passes the full check wins; one with other terms binds nothing.
 * - `mandate_cancelled` by the payer ends the subscription.
 * Each event is acted on once (`billing_event_done`), whatever the number of workers or runs.
 */
export function createMandateProcessor(opts: {
  prisma: DbClient
  networks: EvmNetwork[]
  checkoutBaseUrl: string
  log?: (line: Record<string, unknown>) => void
}) {
  const { prisma, networks } = opts
  const log = opts.log ?? ((line) => console.log(JSON.stringify({ service: 'billing', ...line })))
  const view = (m: MandateRow) => mandateView(m, networks, opts.checkoutBaseUrl)
  /** The contract the confirmation service reads on this network: the only one events come from. */
  const contractOf = (networkId: string) => {
    const address = networks.find((n) => n.id === networkId)?.mandates
    if (!address) throw new Error(`${networkId}: no mandates contract configured`)
    return address.toLowerCase()
  }

  async function bind(tx: Tx, e: ChainEventRow): Promise<string> {
    const p = e.payload as unknown as CreatedPayload
    const ref = (p.checkoutRef ?? '').toLowerCase()
    // An open-network order (ADR 0009) binds on whichever network of the plan the payer signed first.
    const found = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM mandate WHERE checkout_ref = ${ref} FOR UPDATE`
    if (found.length === 0) return 'no_order'
    const m = await tx.mandate.findUniqueOrThrow({ where: { id: found[0]!.id }, include: { plan: { include: { prices: true } } } })
    // A pending order fixed to another network is not this network's order. Once bound, a second
    // mandate anywhere is the payer's spare allowance: worth a look either way.
    if (m.network !== null && m.network !== e.network && m.status === 'pending') return 'no_order'
    if (m.status !== 'pending') {
      if (m.status === 'active') log({ level: 'alert', event: 'second_mandate_for_order', network: e.network, chainEventId: e.id.toString() })
      return `not_pending:${m.status}`
    }
    if (e.seenAt.getTime() > m.linkExpiresAt.getTime()) return 'link_expired'
    // Fixed network: the terms frozen in the mandate. Open: the plan's frozen tariff of the network and
    // token the payer signed; the plan's prices never change, so this is what the merchant agreed to.
    const offer =
      m.network === null
        ? m.plan.prices.find((x) => x.network === e.network && x.tokenAddress === p.token.toLowerCase())
        : m.plan.prices.find((x) => x.network === m.network && x.token === m.token)
    if (!offer) return 'terms_mismatch:token'
    const expectedPrice = m.expectedPrice ?? offer.price
    const expectedCap = m.expectedCap ?? offer.cap
    const cap = BigInt(p.capPerPeriod)
    const mismatch =
      p.token.toLowerCase() !== offer.tokenAddress
        ? 'token'
        : BigInt(p.price) !== BigInt(expectedPrice.toFixed(0))
          ? 'price'
          : cap < BigInt(offer.amount.toFixed(0)) || cap > BigInt(expectedCap.toFixed(0))
            ? 'cap'
            : Number(p.period) !== m.expectedPeriod
              ? 'period'
              : Number(p.maxCycles) !== m.expectedMaxCycles
                ? 'max_cycles'
                : // Long enough for the whole plan (12 periods if unlimited): a front-runner's mandate
                  // that expires in an hour must not take the customer's order (spec §6a rule 4).
                  Number(p.expiry) * 1000 < Date.now() + (m.expectedMaxCycles || 12) * m.plan.periodSeconds * 1000
                  ? 'expiry'
                  : null
    if (mismatch) return `terms_mismatch:${mismatch}`
    // The payer of a mandate is whoever sent it; until checkout (stage 5a) knows the payer, a second
    // valid-looking mandate for one order is worth a look.
    const now = new Date()
    const activated = await tx.mandate.update({
      where: { id: m.id },
      data: {
        status: 'active',
        // Filled once here for an open-network order; the database allows it only together with binding.
        network: e.network,
        token: offer.token,
        expectedPrice,
        expectedCap,
        chainMandateId: p.mandateId,
        contractAddress: contractOf(e.network),
        payerAddress: p.payer,
        activatedAt: now,
        // ADR 0002, decision 5: the first charge right after activation.
        firstChargeAt: now,
        billingAnchorAt: now,
        billingAnchorCycle: 0,
        nextChargeAt: now,
      },
      include: { plan: true },
    })
    await recordEvent(tx, { merchantId: m.merchantId, type: 'mandate.activated', dedupKey: `mandate.activated:${m.id}`, data: view(activated) })
    return 'activated'
  }

  async function payerCancelled(tx: Tx, e: ChainEventRow): Promise<string> {
    if (e.mandateId === null) return 'no_mandate_id'
    const found = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM mandate WHERE network = ${e.network} AND contract_address = ${contractOf(e.network)} AND chain_mandate_id = ${e.mandateId} FOR UPDATE`
    if (found.length === 0) return 'no_order'
    const m = await tx.mandate.findUniqueOrThrow({ where: { id: found[0]!.id }, include: { plan: true } })
    if (!['active', 'overdue'].includes(m.status)) return `not_active:${m.status}`
    const cancelled = await tx.mandate.update({
      where: { id: m.id },
      // checkout §6: on chain the payer revoked the mandate itself; by link it is only our record.
      data: { status: 'cancelled', cancelledAt: new Date(), cancelledBy: 'payer_onchain', nextChargeAt: null },
      include: { plan: true },
    })
    await recordEvent(tx, { merchantId: m.merchantId, type: 'mandate.cancelled', dedupKey: `mandate.cancelled:${m.id}`, data: view(cancelled) })
    return 'cancelled'
  }

  async function processNetwork(networkId: string, batch = 200) {
    const counts: Record<string, number> = {}
    for (;;) {
      const events = await prisma.chainEvent.findMany({
        where: {
          network: networkId,
          status: 'final',
          kind: { in: ['mandate_created', 'mandate_cancelled'] },
          billingDone: { is: null },
        },
        orderBy: [{ blockNumber: 'asc' }, { id: 'asc' }],
        take: batch,
      })
      for (const e of events) {
        let outcome: string
        try {
          outcome = await prisma.$transaction(async (tx) => {
            const result = e.kind === 'mandate_created' ? await bind(tx, e) : await payerCancelled(tx, e)
            // Two workers on one event: the mandate row lock queues them, and the second one's insert
            // here hits the primary key and rolls back everything it did.
            await tx.billingEventDone.create({ data: { chainEventId: e.id, outcome: result } })
            return result
          })
        } catch (error) {
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') continue
          throw error
        }
        counts[outcome] = (counts[outcome] ?? 0) + 1
        if (outcome.startsWith('terms_mismatch') || outcome === 'link_expired') {
          log({ level: 'warn', event: 'mandate_not_bound', network: networkId, chainEventId: e.id.toString(), outcome })
        }
      }
      if (events.length < batch) return counts
    }
  }

  /** Pending links nobody signed in time. */
  async function expireLinks(now = new Date()) {
    const { count } = await prisma.mandate.updateMany({
      where: { status: 'pending', linkExpiresAt: { lt: new Date(now.getTime() - expiryGraceMs) } },
      data: { status: 'expired' },
    })
    return count
  }

  return { processNetwork, expireLinks }
}

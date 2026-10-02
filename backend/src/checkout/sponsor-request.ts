import { getAddress, isAddress, recoverTypedDataAddress, type Address, type Hex } from 'viem'
import { z } from 'zod'

import { mandateAuthorizationTypes } from '../chains/evm/abi'
import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { Prisma } from '../generated/prisma/client'
import type { CheckoutChain } from './chain'
import { offersOf, offerView, visibleStatus, type MandateRow } from './page'

/**
 * The public half of sponsoring (ADR 0005, security review stage 5a #1-#4): the API checks a
 * payer's signed mandate and records a request. It holds no key; the sponsor process re-checks the
 * request with a free dry run before it signs anything. Every check that costs nothing is made
 * here, so a bad request never reaches the point where gas is spent.
 */

/** A signature is good for half an hour at most (review #2): a leaked one soon expires. */
export const maxSignatureTtlSeconds = 30 * 60
/** Attempts per link (review #4): a payer whose wallet keeps reverting stops costing us gas. */
export const maxSponsorAttempts = 3

const hex = (bytes: number) => z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`))
const uint = z.string().regex(/^[0-9]{1,78}$/)

export const sponsorSchema = z
  .object({
    network: z.enum(['bsc', 'polygon']),
    token: z.enum(['USDT', 'USDC']),
    payer: z.string().refine((a) => isAddress(a, { strict: false })),
    expiry: z.number().int().positive(),
    nonce: uint,
    deadline: z.number().int().positive(),
    signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
    permit: z.object({ value: uint, deadline: z.number().int().positive(), v: z.union([z.literal(27), z.literal(28)]), r: hex(32), s: hex(32) }).strict().nullable(),
  })
  .strict()

export type SponsorBody = z.infer<typeof sponsorSchema>

export class SponsorRefusal extends Error {
  override name = 'SponsorRefusal'
  constructor(
    readonly status: 400 | 409 | 422 | 429 | 503,
    readonly code: string,
  ) {
    super(code)
  }
}

/** Seconds a mandate must last so that the binding accepts it (billing/mandates.ts, rule 4). */
export function requiredLifetimeSeconds(m: Pick<MandateRow, 'expectedMaxCycles' | 'plan'>) {
  return (m.expectedMaxCycles || 12) * m.plan.periodSeconds
}

export async function requestSponsoredMandate(opts: { prisma: DbClient; networks: EvmNetwork[]; chains: Map<string, CheckoutChain> }, m: MandateRow, body: SponsorBody, now: Date) {
  const { prisma } = opts
  if (visibleStatus(m, now) !== 'pending') throw new SponsorRefusal(409, 'not_pending')
  const offer = offersOf(m, opts.networks).find((o) => o.network.chain === body.network && o.price.token === body.token)
  const chain = offer && opts.chains.get(offer.network.id)
  if (!offer || !chain) throw new SponsorRefusal(422, 'offer_not_available')
  if (offer.network.checkoutGas !== 'sponsored') throw new SponsorRefusal(422, 'not_sponsored_here')
  if (await prisma.chainHalt.findUnique({ where: { network: offer.network.id } })) throw new SponsorRefusal(409, 'network_paused')

  const t = Math.floor(now.getTime() / 1000)
  if (body.deadline <= t || body.deadline > t + maxSignatureTtlSeconds) throw new SponsorRefusal(422, 'bad_deadline')
  const need = requiredLifetimeSeconds(m)
  // At least what the binding needs (plus a day of slack for finality), at most a month more.
  if (body.expiry < t + need + 86_400 || body.expiry > t + need + 30 * 86_400) throw new SponsorRefusal(422, 'bad_expiry')
  if (body.permit && (body.permit.deadline <= t || body.permit.deadline > t + maxSignatureTtlSeconds)) throw new SponsorRefusal(422, 'bad_permit_deadline')

  const view = offerView(m, offer.price, offer.network, now, false)
  const payer = getAddress(body.payer)
  const terms = { ...view.sign.terms, expiry: body.expiry }
  const message = {
    payer,
    token: terms.token,
    price: BigInt(terms.price),
    capPerPeriod: BigInt(terms.capPerPeriod),
    period: terms.period,
    maxCycles: terms.maxCycles,
    expiry: terms.expiry,
    checkoutRef: terms.checkoutRef,
    nonce: BigInt(body.nonce),
    deadline: BigInt(body.deadline),
  }
  // The terms come from our plan, never from the request: a signature over anything else fails here.
  let signer: Address | null = null
  try {
    signer = await recoverTypedDataAddress({ domain: view.sign.domain, types: mandateAuthorizationTypes, primaryType: 'MandateAuthorization', message, signature: body.signature as Hex })
  } catch {
    signer = null
  }
  let state
  let contractWallet = false
  try {
    if (signer !== payer) contractWallet = await chain.hasCode(payer)
    state = await chain.payerState(payer, view.token_address, view.sign.permit !== null)
  } catch {
    throw new SponsorRefusal(503, 'chain_unavailable')
  }
  if (signer !== payer && !contractWallet) throw new SponsorRefusal(422, 'bad_signature')
  if (BigInt(body.nonce) !== state.mandateNonce) throw new SponsorRefusal(409, 'stale_nonce')
  const amount = BigInt(offer.price.amount.toFixed(0))
  // Review #1: no sponsored mandate for a wallet that cannot pay the first charge.
  if (state.balance < amount) throw new SponsorRefusal(422, 'insufficient_balance')
  if (body.permit) {
    if (view.sign.permit === null) throw new SponsorRefusal(422, 'permit_not_supported')
    if (BigInt(body.permit.value) < amount) throw new SponsorRefusal(422, 'permit_too_small')
  } else if (state.allowance < amount) throw new SponsorRefusal(422, 'allowance_required')

  const request = { terms, nonce: body.nonce, deadline: body.deadline, signature: body.signature, permit: body.permit }
  return prisma.$transaction(async (tx) => {
    // Row lock on the link: two requests for one link queue up here.
    await tx.$queryRaw`SELECT id FROM mandate WHERE id = ${m.id} FOR UPDATE`
    const done = await tx.sponsoredTx.findMany({ where: { mandateId: m.id, kind: 'sponsor_mandate' }, orderBy: { attempt: 'desc' } })
    if (done.some((r) => ['requested', 'signed', 'sent'].includes(r.status))) throw new SponsorRefusal(409, 'in_progress')
    if (done.some((r) => r.status === 'mined')) throw new SponsorRefusal(409, 'already_sent')
    if (done.length >= maxSponsorAttempts) throw new SponsorRefusal(429, 'too_many_attempts')
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    const counted = { network: offer.network.id, kind: 'sponsor_mandate', createdAt: { gte: dayStart }, status: { not: 'rejected' } }
    const [merchantToday, allToday] = await Promise.all([tx.sponsoredTx.count({ where: { ...counted, merchantId: m.merchantId } }), tx.sponsoredTx.count({ where: counted })])
    if (merchantToday >= offer.network.sponsorLimits.perMerchantPerDay || allToday >= offer.network.sponsorLimits.perDay) throw new SponsorRefusal(429, 'daily_limit')
    return tx.sponsoredTx.create({
      data: {
        mandateId: m.id,
        merchantId: m.merchantId,
        network: offer.network.id,
        kind: 'sponsor_mandate',
        attempt: (done[0]?.attempt ?? 0) + 1,
        payer: payer.toLowerCase(),
        request: request as unknown as Prisma.InputJsonValue,
        status: 'requested',
      },
    })
  })
}

export const gasSchema = z
  .object({
    network: z.enum(['bsc', 'polygon']),
    token: z.enum(['USDT', 'USDC']),
    payer: z.string().refine((a) => isAddress(a, { strict: false })),
  })
  .strict()

/** Over the estimate: the payer's own transactions must still fit if the price moves a little. */
const grantMarginBps = 15_000n

/**
 * BNB Chain (ADR 0005): the payer signs themselves, and may ask once per link for the native coin
 * to do it. Only to a wallet that already holds the first payment and lacks the gas for it, for
 * the estimate × 1.5, under a hard ceiling and the daily caps.
 */
export async function requestGasGrant(opts: { prisma: DbClient; networks: EvmNetwork[]; chains: Map<string, CheckoutChain> }, m: MandateRow, body: z.infer<typeof gasSchema>, now: Date) {
  const { prisma } = opts
  if (visibleStatus(m, now) !== 'pending') throw new SponsorRefusal(409, 'not_pending')
  const offer = offersOf(m, opts.networks).find((o) => o.network.chain === body.network && o.price.token === body.token)
  const chain = offer && opts.chains.get(offer.network.id)
  if (!offer || !chain) throw new SponsorRefusal(422, 'offer_not_available')
  if (offer.network.checkoutGas !== 'payer') throw new SponsorRefusal(422, 'not_needed_here')
  if (await prisma.chainHalt.findUnique({ where: { network: offer.network.id } })) throw new SponsorRefusal(409, 'network_paused')
  if (await prisma.sponsoredTx.findFirst({ where: { mandateId: m.id, kind: 'gas_grant' } })) throw new SponsorRefusal(409, 'already_granted')

  const payer = getAddress(body.payer)
  const view = offerView(m, offer.price, offer.network, now, false)
  const amount = BigInt(offer.price.amount.toFixed(0))
  let state
  let gas
  try {
    state = await chain.payerState(payer, view.token_address, false)
    const terms = { ...view.sign.terms, price: BigInt(view.sign.terms.price), capPerPeriod: BigInt(view.sign.terms.capPerPeriod) }
    gas = await chain.payerGas(payer, terms, state.allowance < amount)
  } catch {
    throw new SponsorRefusal(503, 'chain_unavailable')
  }
  if (state.balance < amount) throw new SponsorRefusal(422, 'insufficient_balance')
  if ('revert' in gas) throw new SponsorRefusal(422, 'simulation_failed')
  const value = (gas.wei * grantMarginBps) / 10_000n
  if (state.native >= value) throw new SponsorRefusal(409, 'gas_not_needed')
  if (value > offer.network.sponsorLimits.maxGrantWei) throw new SponsorRefusal(422, 'gas_too_expensive')

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM mandate WHERE id = ${m.id} FOR UPDATE`
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    const counted = { network: offer.network.id, kind: 'gas_grant', createdAt: { gte: dayStart }, status: { not: 'rejected' } }
    const [merchantToday, allToday] = await Promise.all([tx.sponsoredTx.count({ where: { ...counted, merchantId: m.merchantId } }), tx.sponsoredTx.count({ where: counted })])
    if (merchantToday >= offer.network.sponsorLimits.perMerchantPerDay || allToday >= offer.network.sponsorLimits.perDay) throw new SponsorRefusal(429, 'daily_limit')
    // The unique (mandate, kind, attempt) makes "once per link" hold even against a race.
    return tx.sponsoredTx.create({
      data: {
        mandateId: m.id,
        merchantId: m.merchantId,
        network: offer.network.id,
        kind: 'gas_grant',
        attempt: 1,
        payer: payer.toLowerCase(),
        request: { estimate_wei: gas.wei.toString() },
        status: 'requested',
        valueWei: value.toString(),
      },
    })
  })
}

import { randomBytes } from 'node:crypto'
import { getAddress, type Hex } from 'viem'
import { z } from 'zod'

import { cancelByPayerLink, mandateView } from '../billing/mandates'
import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import type { CheckoutChain } from './chain'
import type { MandateRow } from './page'
import { SponsorRefusal } from './sponsor-request'

/**
 * Cancel by link (docs/specs/checkout.md §6, ADR 0005 decision 2). Opening the link only shows;
 * cancelling needs proof: by default a free wallet signature of a one-time message naming the
 * merchant, the plan and this subscription; as a fallback, the last six characters of the wallet
 * address, a few attempts per link for good. The risk is a stranger's cancel, not money: no
 * funds move this way.
 */

const challengeTtlMs = 10 * 60_000
/** Misses of the address suffix per link, ever: 16^6 values against 5 guesses. */
export const maxSuffixMisses = 5
const cancellable = ['active', 'overdue', 'blocked']

export const cancelTypes = {
  CancelSubscription: [
    { name: 'action', type: 'string' },
    { name: 'merchant', type: 'string' },
    { name: 'plan', type: 'string' },
    { name: 'subscription', type: 'string' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'expires', type: 'uint256' },
  ],
} as const

export const cancelSchema = z.union([
  z.object({ nonce: z.string().regex(/^0x[0-9a-f]{64}$/), signature: z.string().regex(/^0x[0-9a-fA-F]+$/).max(2000) }).strict(),
  z.object({ address_suffix: z.string().regex(/^[0-9a-fA-F]{6}$/) }).strict(),
])

function typedData(m: MandateRow, network: EvmNetwork, nonce: Hex, expiresAt: Date) {
  return {
    // No verifyingContract: this message never reaches a chain. chainId is the subscription's,
    // which wallets require to match the network they are on.
    domain: { name: 'Loply', version: '1', chainId: network.chainId },
    types: cancelTypes,
    primaryType: 'CancelSubscription' as const,
    message: {
      action: 'Cancel subscription',
      merchant: m.merchant.name,
      plan: m.plan.name,
      subscription: m.id,
      nonce,
      expires: BigInt(Math.floor(expiresAt.getTime() / 1000)),
    },
  }
}

function boundNetwork(m: MandateRow, networks: EvmNetwork[]) {
  if (!cancellable.includes(m.status) || !m.payerAddress || m.network === null) throw new SponsorRefusal(409, 'not_cancellable')
  const network = networks.find((n) => n.id === m.network)
  if (!network) throw new SponsorRefusal(409, 'not_cancellable')
  return network
}

export async function createCancelChallenge(prisma: DbClient, m: MandateRow, networks: EvmNetwork[], now: Date) {
  const network = boundNetwork(m, networks)
  const nonce = `0x${randomBytes(32).toString('hex')}` as Hex
  const expiresAt = new Date(now.getTime() + challengeTtlMs)
  await prisma.cancelChallenge.create({ data: { id: nonce, mandateId: m.id, expiresAt } })
  const t = typedData(m, network, nonce, expiresAt)
  // JSON: bigint as a decimal string, as wallets take it in eth_signTypedData_v4.
  return { ...t, message: { ...t.message, expires: t.message.expires.toString() } }
}

export async function cancelByLink(
  opts: { prisma: DbClient; networks: EvmNetwork[]; chains: Map<string, CheckoutChain>; checkoutBaseUrl: string },
  m: MandateRow,
  body: z.infer<typeof cancelSchema>,
  now: Date,
) {
  const { prisma } = opts
  const network = boundNetwork(m, opts.networks)
  const payer = getAddress(m.payerAddress!)
  const view = (row: Parameters<typeof mandateView>[0]) => mandateView(row, opts.networks, opts.checkoutBaseUrl)

  if ('address_suffix' in body) {
    // Counted under the subscription's row lock: parallel guesses queue up and the limit holds.
    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM mandate WHERE id = ${m.id} FOR UPDATE`
      const misses = await tx.cancelAttempt.count({ where: { mandateId: m.id, method: 'address_suffix', ok: false } })
      if (misses >= maxSuffixMisses) return { refused: 'suffix_locked' as const }
      const ok = payer.slice(-6).toLowerCase() === body.address_suffix.toLowerCase()
      await tx.cancelAttempt.create({ data: { mandateId: m.id, method: 'address_suffix', ok } })
      if (!ok) return { refused: misses + 1 >= maxSuffixMisses ? ('suffix_locked' as const) : ('wrong_suffix' as const) }
      return { cancelled: await cancelByPayerLink(tx, m.id, view) }
    })
    if ('refused' in outcome && outcome.refused) throw new SponsorRefusal(outcome.refused === 'suffix_locked' ? 429 : 422, outcome.refused)
    return 'cancelled' in outcome ? outcome.cancelled : null
  }

  const challenge = await prisma.cancelChallenge.findUnique({ where: { id: body.nonce } })
  if (!challenge || challenge.mandateId !== m.id || challenge.usedAt || challenge.expiresAt.getTime() < now.getTime()) {
    throw new SponsorRefusal(422, 'bad_challenge')
  }
  const chain = opts.chains.get(network.id)
  if (!chain) throw new SponsorRefusal(503, 'chain_unavailable')
  const ok = await chain.verifyTyped({ address: payer, ...typedData(m, network, challenge.id as Hex, challenge.expiresAt), signature: body.signature as Hex })
  if (!ok) {
    await prisma.cancelAttempt.create({ data: { mandateId: m.id, method: 'signature', ok: false } })
    throw new SponsorRefusal(422, 'bad_signature')
  }
  return prisma.$transaction(async (tx) => {
    // Used once: a second request with the same signature finds it used (the trigger refuses).
    await tx.cancelChallenge.update({ where: { id: challenge.id }, data: { usedAt: now } })
    await tx.cancelAttempt.create({ data: { mandateId: m.id, method: 'signature', ok: true } })
    return cancelByPayerLink(tx, m.id, view)
  })
}

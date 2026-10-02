import { getAddress, type Address, type Hex } from 'viem'

import { formatCents, formatUnits } from '../billing/pricing'
import type { EvmNetwork, TokenSymbol } from '../chains/networks'
import type { DbClient } from '../db'
import type { Prisma } from '../generated/prisma/client'

/**
 * What the checkout page shows and what it asks the wallet to sign (docs/specs/checkout.md §4, §6).
 * Public: anyone holding the link sees it (§3), so nothing here identifies the payer beyond a short
 * address prefix, and never the last six characters (the cancel fallback, ADR 0005).
 */

export type MandateRow = Prisma.MandateGetPayload<{ include: { plan: { include: { prices: true } }; merchant: true } }>
type PriceRow = MandateRow['plan']['prices'][number]

/** Expiry margin over the whole plan: the binding requires (max_charges || 12) periods (billing). */
const expiryMarginSeconds = 7 * 86_400

export const finalStatuses = ['cancelled', 'exhausted', 'expired'] as const

export async function findByToken(prisma: DbClient, token: string) {
  // The token is ≥128 random bits (checkout §3): a lookup by it is the whole access check.
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null
  return prisma.mandate.findUnique({ where: { checkoutToken: token }, include: { plan: { include: { prices: true } }, merchant: true } })
}

/** The status the payer should see: a pending link past its time is expired even before the worker says so. */
export function visibleStatus(m: Pick<MandateRow, 'status' | 'linkExpiresAt'>, now: Date) {
  return m.status === 'pending' && m.linkExpiresAt.getTime() <= now.getTime() ? 'expired' : m.status
}

/** Offers the payer may sign: the merchant's fixed network and token, or every one of the plan (ADR 0009). */
export function offersOf(m: MandateRow, networks: EvmNetwork[]) {
  return m.plan.prices
    .filter((p) => (m.network === null ? true : p.network === m.network && p.token === m.token))
    .flatMap((p) => {
      const network = networks.find((n) => n.id === p.network)
      return network?.mandates ? [{ price: p, network }] : []
    })
}

export function offerView(m: MandateRow, price: PriceRow, network: EvmNetwork, now: Date, halted: boolean) {
  const d = price.decimals
  const units = (x: Prisma.Decimal) => formatUnits(BigInt(x.toFixed(0)), d)
  const token = network.tokens[price.token as TokenSymbol]
  const nowSeconds = Math.floor(now.getTime() / 1000)
  const expiry = nowSeconds + (m.expectedMaxCycles || 12) * m.plan.periodSeconds + expiryMarginSeconds
  const permit = network.checkoutGas === 'sponsored' ? token?.permit : undefined
  return {
    network: network.chain,
    chain_id: network.chainId,
    token: price.token,
    token_address: getAddress(price.tokenAddress),
    decimals: d,
    customer_pays: units(price.amount),
    breakdown:
      m.plan.feeBearer === 'customer'
        ? { price: units(price.price), commission: units(price.commission), transaction_fee: units(price.transactionFee) }
        : null,
    cap: units(price.cap),
    /** Who pays the gas of signing (ADR 0005). */
    gas: network.checkoutGas,
    wallet: network.wallet,
    available: !halted,
    contract: network.mandates as Address,
    sign: {
      domain: { name: 'LoplyMandates', version: '1', chainId: network.chainId, verifyingContract: network.mandates as Address },
      terms: {
        token: getAddress(price.tokenAddress),
        price: price.price.toFixed(0),
        capPerPeriod: price.cap.toFixed(0),
        period: m.expectedPeriod,
        maxCycles: m.expectedMaxCycles,
        expiry,
        checkoutRef: m.checkoutRef as Hex,
      },
      permit: permit
        ? {
            name: permit.name,
            version: permit.version,
            verifyingContract: getAddress(price.tokenAddress),
            ...(permit.domain === 'salt' ? { salt: `0x${network.chainId.toString(16).padStart(64, '0')}` } : { chainId: network.chainId }),
          }
        : null,
    },
  }
}

/** Only the start of an address: enough for the payer to recognise their wallet, useless to others. */
export function addressHint(address: string | null) {
  return address ? `${getAddress(address).slice(0, 6)}…` : null
}

export async function pageView(prisma: DbClient, m: MandateRow, networks: EvmNetwork[], now: Date) {
  const status = visibleStatus(m, now)
  const halts = await prisma.chainHalt.findMany({ where: { network: { in: networks.map((n) => n.id) } } })
  const offers =
    status === 'pending'
      ? offersOf(m, networks).map(({ price, network }) => offerView(m, price, network, now, halts.some((h) => h.network === network.id)))
      : []
  const bound = m.network !== null && m.chainMandateId !== null
  const charges = bound
    ? await prisma.charge.findMany({ where: { mandateId: m.id, status: 'completed' }, orderBy: { cycle: 'asc' }, take: 120 })
    : []
  const boundPrice = bound ? m.plan.prices.find((p) => p.network === m.network && p.token === m.token) : undefined
  const [sponsored] = await prisma.sponsoredTx.findMany({ where: { mandateId: m.id }, orderBy: { id: 'desc' }, take: 1 })
  return {
    status,
    merchant: { name: m.merchant.name },
    plan: {
      name: m.plan.name,
      price: formatCents(m.plan.priceCents),
      currency: m.plan.currency,
      period: m.plan.period,
      period_seconds: m.plan.periodSeconds,
      max_charges: m.plan.maxCharges,
    },
    expires_at: status === 'pending' ? m.linkExpiresAt.toISOString() : null,
    network_fixed: m.network !== null,
    offers,
    subscription: bound
      ? {
          network: networks.find((n) => n.id === m.network)?.chain ?? m.network,
          token: m.token,
          payer: addressHint(m.payerAddress),
          // Public on chain anyway; the page needs them to offer revoking the mandate there too (§6).
          chain_id: networks.find((n) => n.id === m.network)?.chainId ?? null,
          contract: m.contractAddress ? getAddress(m.contractAddress) : null,
          chain_mandate_id: m.chainMandateId?.toFixed(0) ?? null,
          wallet: networks.find((n) => n.id === m.network)?.wallet ?? null,
          activated_at: m.activatedAt?.toISOString() ?? null,
          next_charge_at: ['active', 'overdue'].includes(m.status) ? (m.nextChargeAt?.toISOString() ?? null) : null,
          charges_done: m.chargesDone,
          charges: charges.map((c) => ({
            charged_at: c.completedAt?.toISOString() ?? null,
            amount: boundPrice ? formatUnits(BigInt(c.amount.toFixed(0)), boundPrice.decimals) : null,
            tx_hash: c.txHash,
          })),
          cancelled_at: m.cancelledAt?.toISOString() ?? null,
          cancelled_by: m.cancelledBy,
        }
      : null,
    /** The latest gas we pay for this link (ADR 0005): the page polls it after sending a signature. */
    sponsored: sponsored ? { kind: sponsored.kind, status: sponsored.status, reason: sponsored.reason, tx_hash: sponsored.txHash } : null,
    success_url: m.successUrl,
  }
}
